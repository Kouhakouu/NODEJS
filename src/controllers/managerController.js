const bcrypt = require('bcrypt');
const db = require('../models');
const { lockLessonStudent } = require('../utils/performanceLock');
const { safeStr, formatDateVN, toVNYmd, jsonToText } = require("../utils/emailHelpers");
const {
    parseGradeLevels,
    formatGradeLevels,
    gradeLevelWhere,
    getManagerGradeLevels,
    setManagerGradeLevels
} = require('../utils/managerGrades');
// Lazy-load để cold start không phải nạp nodemailer/handlebars khi request không gửi mail
const sendLessonResultEmailsBatch = (...args) => require("../services/emailService").sendLessonResultEmailsBatch(...args);
const renderSubject = (...args) => require("../services/emailService").renderSubject(...args);
const sendQuizSubmissionEmail = (...args) => require("../services/emailService").sendQuizSubmissionEmail(...args);
const sendQuizResultEmail = (...args) => require("../services/emailService").sendQuizResultEmail(...args);

const getManagedClass = async (managerId, classId, options = {}) => {
    // 1 quản lý có thể phụ trách nhiều khối nên lọc lớp theo cả danh sách khối
    const gradeLevels = await getManagerGradeLevels(managerId, { transaction: options.transaction });

    const classroom = await db.Class.findOne({
        where: { id: classId, gradeLevel: gradeLevelWhere(gradeLevels) },
        attributes: ['id', 'className', 'gradeLevel'],
        transaction: options.transaction
    });
    if (!classroom) {
        const error = new Error('Class not found in manager grade');
        error.statusCode = 404;
        throw error;
    }

    return { gradeLevels, classroom };
};

const sendControllerError = (res, error, fallbackMessage) => {
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({ message: error.message || fallbackMessage });
};

// Lấy thông tin tất cả các manager kèm email từ User
const getManagerInfo = async (req, res) => {
    try {
        const managers = await db.Manager.findAll({
            attributes: ['userId', 'fullName', 'phoneNumber', 'gradeLevel'],
            include: [
                { model: db.User, as: 'user', attributes: ['email'] },
                { model: db.Manager_Grade, as: 'grades', attributes: ['gradeLevel'] }
            ]
        });

        const result = managers.map(m => {
            const fromTable = parseGradeLevels((m.grades || []).map(g => g.gradeLevel));
            // Quản lý cũ chưa backfill sang Manager_Grades thì đọc tạm cột cũ
            const gradeLevels = fromTable.length ? fromTable : parseGradeLevels(m.gradeLevel);
            return {
                userId: m.userId,
                fullName: m.fullName,
                phoneNumber: m.phoneNumber,
                gradeLevels,                                 // mảng các khối phụ trách
                gradeLevel: formatGradeLevels(gradeLevels),  // chuỗi "6,7,8,9" cho giao diện
                email: m.user?.email || null
            };
        });

        return res.status(200).json(result);
    } catch (error) {
        console.error('getManagerInfo error:', error);
        return res.status(500).json({ error: 'Internal server error' });
    }
};

// Tạo mới Manager (User + Manager profile)
const createManager = async (req, res) => {
    try {
        const { fullName, email, phoneNumber, password, gradeLevel, gradeLevels } = req.body;
        // Nhận cả chuỗi "6,7,8,9" lẫn mảng ["6","7"]
        const levels = parseGradeLevels(gradeLevels ?? gradeLevel);
        if (!fullName || !email || !password || levels.length === 0) {
            return res.status(400).json({ message: 'Vui lòng nhập đầy đủ thông tin.' });
        }

        const hashed = await bcrypt.hash(password, 10);

        const t = await db.sequelize.transaction();
        let manager;
        try {
            const user = await db.User.create({
                email,
                password: hashed,
                roleId: 3 // roleId của Manager
            }, { transaction: t });

            manager = await db.Manager.create({
                userId: user.userId,
                fullName,
                phoneNumber,
                gradeLevel: formatGradeLevels(levels)
            }, { transaction: t });

            await setManagerGradeLevels(manager.userId, levels, { transaction: t });
            await t.commit();

            return res.status(201).json({
                message: 'Tạo quản lý thành công!',
                manager: {
                    userId: manager.userId,
                    fullName: manager.fullName,
                    phoneNumber: manager.phoneNumber,
                    gradeLevels: levels,
                    gradeLevel: formatGradeLevels(levels),
                    email: user.email
                }
            });
        } catch (error) {
            await t.rollback();
            throw error;
        }
    } catch (error) {
        console.error('createManager error:', error);
        return res.status(500).json({ error: error.message || 'Internal server error' });
    }
};

// Cập nhật Manager và User kèm danh sách khối phụ trách
const updateManager = async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
        const managerId = parseInt(req.params.id, 10);
        const { fullName, email, phoneNumber, password, gradeLevel, gradeLevels } = req.body;
        const rawLevels = gradeLevels ?? gradeLevel;

        const manager = await db.Manager.findByPk(managerId, { transaction: t });
        if (!manager) {
            await t.rollback();
            return res.status(404).json({ message: 'Manager not found.' });
        }

        const user = await db.User.findByPk(managerId, { transaction: t });
        if (!user) {
            await t.rollback();
            return res.status(404).json({ message: 'User not found.' });
        }

        if (email) user.email = email;
        if (password) user.password = await bcrypt.hash(password, 10);
        await user.save({ transaction: t });

        if (fullName) manager.fullName = fullName;
        if (phoneNumber) manager.phoneNumber = phoneNumber;
        await manager.save({ transaction: t });

        // Chỉ ghi đè khối khi client có gửi lên (tránh xoá nhầm khi update thiếu trường)
        let levels;
        if (rawLevels !== undefined && rawLevels !== null && String(rawLevels).trim() !== '') {
            levels = await setManagerGradeLevels(managerId, rawLevels, { transaction: t });
        } else {
            levels = await getManagerGradeLevels(managerId, { transaction: t });
        }

        await t.commit();

        return res.status(200).json({
            message: 'Cập nhật quản lý thành công!',
            manager: {
                userId: manager.userId,
                fullName: manager.fullName,
                phoneNumber: manager.phoneNumber,
                gradeLevels: levels,
                gradeLevel: formatGradeLevels(levels),
                email: user.email
            }
        });
    } catch (error) {
        await t.rollback();
        console.error('updateManager error:', error);
        return res.status(500).json({ error: error.message || 'Internal server error' });
    }
};

// Xóa Manager (thực chất xóa User, cascade sẽ xóa Manager)
const deleteManager = async (req, res) => {
    try {
        const managerId = parseInt(req.params.id, 10);
        const deleted = await db.User.destroy({ where: { userId: managerId } });
        if (!deleted) return res.status(404).json({ message: 'Manager/User not found.' });
        return res.status(200).json({ message: 'Xóa quản lý thành công!' });
    } catch (error) {
        console.error('deleteManager error:', error);
        return res.status(500).json({ error: error.message || 'Internal server error' });
    }
};

// Lấy danh sách lớp theo gradeLevel của Manager (trang quản lý)
const getManagerClasses = async (req, res) => {
    try {
        const managerId = req.user.userId;
        const gradeLevels = await getManagerGradeLevels(managerId);

        const classes = await db.Class.findAll({
            where: { gradeLevel: gradeLevelWhere(gradeLevels) },
            attributes: [
                'id',
                'className',
                'gradeLevel',
                [db.sequelize.fn('COUNT', db.sequelize.col('students.id')), 'studentsCount'],
                'class_schedule_id'
            ],
            include: [
                {
                    model: db.ClassSchedule,
                    as: 'classSchedule',
                    attributes: ['id', 'study_day', 'start_time', 'end_time']
                },
                {
                    model: db.Student,
                    as: 'students',
                    attributes: [],
                    through: { attributes: [] }
                }
            ],
            group: [
                'Class.id',
                'Class.className',
                'Class.gradeLevel',
                'Class.class_schedule_id',
                'classSchedule.id',
                'classSchedule.study_day',
                'classSchedule.start_time',
                'classSchedule.end_time'
            ]
        });

        const result = classes.map(c => ({
            id: c.id,
            className: c.className,
            gradeLevel: c.gradeLevel,
            studentsCount: parseInt(c.get('studentsCount'), 10),
            classSchedule: c.classSchedule
        }));

        return res.status(200).json(result);
    } catch (error) {
        console.error('getManagerClasses error:', error);
        return sendControllerError(res, error, 'Error fetching manager classes');
    }
};

// Tạo buổi học cho Manager
const createLesson = async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
        const { lessonDate, classId } = req.body;
        if (!lessonDate || !classId) {
            await t.rollback();
            return res.status(400).json({ message: 'lessonDate và classId là bắt buộc' });
        }

        const newLesson = await db.Lesson.create({
            lessonContent: '',
            totalTaskLength: '',
            lessonDate,
        }, { transaction: t });

        const newLessonClass = await db.LessonClass.create({
            lessonId: newLesson.id,
            classId
        }, { transaction: t });

        // Snapshot danh sách học sinh hiện tại của lớp vào Lesson_Students
        const studentLinks = await db.Student_Classes.findAll({
            where: { classId },
            attributes: ['studentId'],
            transaction: t
        });

        // Student_Classes chưa có unique index nên có thể trùng (classId, studentId):
        // khử trùng trước khi snapshot để không vi phạm khóa chính của Lesson_Students
        const uniqueStudentIds = [...new Set(studentLinks.map(s => s.studentId))];
        if (uniqueStudentIds.length > 0) {
            await db.LessonStudent.bulkCreate(
                uniqueStudentIds.map(studentId => ({
                    lessonId: newLesson.id,
                    studentId,
                    attendance: true
                })),
                { transaction: t, ignoreDuplicates: true }
            );
        }

        await t.commit();
        return res.status(201).json({
            message: 'Tạo mới buổi học thành công!',
            lesson: newLesson,
            lessonClass: newLessonClass
        });
    } catch (error) {
        await t.rollback();
        console.error('createLesson error:', error);
        return res.status(500).json({ error: error.message || 'Internal server error' });
    }
};

// Xóa buổi học (dùng khi lỡ tạo nhầm) - DELETE /manager/classes/:classId/lessons/:lessonId
const deleteLesson = async (req, res) => {
    const classId = parseInt(req.params.classId, 10);
    const lessonId = parseInt(req.params.lessonId, 10);
    if (!Number.isInteger(classId) || !Number.isInteger(lessonId)) {
        return res.status(400).json({ message: 'classId và lessonId không hợp lệ' });
    }

    const t = await db.sequelize.transaction();
    try {
        // Chỉ cho xóa buổi học thuộc đúng lớp được truyền vào
        const link = await db.LessonClass.findOne({ where: { lessonId, classId }, transaction: t });
        const lesson = link ? await db.Lesson.findByPk(lessonId, { transaction: t }) : null;
        if (!lesson) {
            await t.rollback();
            return res.status(404).json({ message: 'Không tìm thấy buổi học trong lớp này' });
        }

        if (lesson.isLocked) {
            await t.rollback();
            return res.status(409).json({ message: 'Buổi học đã được chốt kết quả. Hãy mở khóa trước khi xóa.' });
        }

        // Các bảng nối (Lesson_Classes, Lesson_Students, ...) tự xóa theo ON DELETE CASCADE,
        // nhưng bản ghi StudentPerformance thì không nên bị bỏ lại mồ côi.
        const performanceLinks = await db.StudentPerformanceLesson.findAll({
            where: { lessonId },
            attributes: ['studentPerformanceId'],
            transaction: t
        });
        const performanceIds = performanceLinks.map(p => p.studentPerformanceId);

        // File bài chấm trên Cloudinary không tự xóa theo CASCADE, lấy public_id trước khi xóa
        const gradedFileRows = await db.LessonStudent.findAll({
            where: { lessonId, gradedFilePublicId: { [db.Sequelize.Op.ne]: null } },
            attributes: ['gradedFilePublicId'],
            transaction: t
        });

        await lesson.destroy({ transaction: t });

        if (performanceIds.length > 0) {
            await db.StudentPerformance.destroy({ where: { id: performanceIds }, transaction: t });
        }

        await t.commit();

        if (gradedFileRows.length > 0) {
            const { destroyGradedFile } = require('../services/gradedFileService');
            await Promise.all(gradedFileRows.map(r => destroyGradedFile(r.gradedFilePublicId)));
        }
        return res.status(200).json({ message: 'Đã xóa buổi học' });
    } catch (error) {
        await t.rollback();
        console.error('deleteLesson error:', error);
        return res.status(500).json({ message: 'Lỗi server khi xóa buổi học' });
    }
};

// Dấu thanh tiếng Việt (huyền, sắc, ngã, hỏi, nặng) ở dạng ký tự tổ hợp sau NFD
const VN_TONE_MARKS = /[̣̀́̃̉]/g;
const INVISIBLE_CHARS = /[​-‍﻿]/g;

// Họ tên để lưu/hiển thị: Unicode dựng sẵn, bỏ ký tự ẩn và khoảng trắng thừa
const cleanStudentName = (name) => String(name || '')
    .normalize('NFC')
    .replace(INVISIBLE_CHARS, '')
    .trim()
    .replace(/\s+/g, ' ');

// Chuẩn hoá họ tên để so khớp: không phân biệt hoa thường, Unicode dựng sẵn/tổ hợp
// và kiểu bỏ dấu cũ/mới ("Hoà" = "Hòa") bằng cách dời dấu thanh về cuối mỗi tiếng
const normalizeStudentName = (name) => String(name || '')
    .normalize('NFD')
    .replace(INVISIBLE_CHARS, '')
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .map(word => word.replace(VN_TONE_MARKS, '') + (word.match(VN_TONE_MARKS) || []).join(''))
    .join(' ');

// DOB trong DB là DATEONLY nên luôn quy về chuỗi 'YYYY-MM-DD' trước khi so khớp
const normalizeDOB = (dob) => {
    if (!dob) return '';
    if (typeof dob === 'string') {
        const trimmed = dob.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
        const parsed = new Date(trimmed);
        return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
    }
    const parsed = new Date(dob);
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
};

const studentMatchKey = (name, dob) => `${normalizeStudentName(name)}|${normalizeDOB(dob)}`;

const DAY_MS = 24 * 60 * 60 * 1000;

const shiftDOB = (dob, days) => new Date(Date.parse(dob) + days * DAY_MS).toISOString().slice(0, 10);

// Các lần import trước lưu ngày sinh bị lùi 1 ngày (lỗi múi giờ khi đọc Excel ở frontend),
// nên khi trùng họ tên thì chấp nhận ngày sinh lệch tối đa 1 ngày
const isNearDOB = (a, b) => {
    const left = normalizeDOB(a);
    const right = normalizeDOB(b);
    if (!left || !right) return false;
    return Math.abs(Date.parse(left) - Date.parse(right)) <= DAY_MS;
};

// Chỉ nhận khi có đúng một học sinh trùng tên và ngày sinh gần khớp, tránh gán nhầm
const findUniqueNearMatch = (students, row) => {
    const matches = students.filter(student =>
        normalizeStudentName(student.fullName) === row.nameKey && isNearDOB(student.DOB, row.DOB)
    );
    return matches.length === 1 ? matches[0] : null;
};

// Model Student validate isEmail nên email sai định dạng trong file phải bỏ đi thay vì làm hỏng cả import
const sanitizeStudentEmail = (email) => {
    const value = String(email || '').trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
};

// Trạng thái học trong file Excel ("Đang học", "Bảo lưu", "Chờ thanh toán"...) -> so khớp không dấu
const normalizeStudyStatus = (status) => String(status || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');

// Chỉ học sinh "Đang học" mới được dùng khi import, các trạng thái khác bị bỏ qua
const isActiveStudyStatus = (status) => normalizeStudyStatus(status) === 'dang hoc';

const cleanText = (value) => String(value || '').normalize('NFC').trim().replace(/\s+/g, ' ');

// File Excel đôi khi nhập sai năm sinh (vd: học sinh lớp 7 sinh năm 2025).
// Ngày sinh phải từ 1990 trở đi và học sinh ít nhất 3 tuổi mới được dùng để tạo/cập nhật hồ sơ.
const MIN_STUDENT_AGE_YEARS = 3;
const isPlausibleDOB = (dob) => {
    const time = Date.parse(dob);
    if (Number.isNaN(time)) return false;
    const now = new Date();
    const latest = Date.UTC(now.getUTCFullYear() - MIN_STUDENT_AGE_YEARS, now.getUTCMonth(), now.getUTCDate());
    return time >= Date.UTC(1990, 0, 1) && time <= latest;
};

// Thông tin hồ sơ lấy theo file:
// - Trường học, email: theo đúng file, ô trống trong file thì xoá trắng trong hồ sơ.
//   Riêng email sai định dạng thì giữ email cũ (không coi là ô trống).
// - Ngày sinh: bắt buộc trong DB nên chỉ cập nhật khi file có ngày sinh hợp lệ.
const computeProfileChanges = (student, row) => {
    const changes = [];
    const currentDOB = normalizeDOB(student.DOB);
    if (row.DOB && !row.DOBWarning && row.DOB !== currentDOB) {
        changes.push({ field: 'DOB', label: 'Ngày sinh', from: currentDOB || null, to: row.DOB });
    }
    if ((row.school || null) !== (cleanText(student.school) || null)) {
        changes.push({ field: 'school', label: 'Trường học', from: student.school || null, to: row.school || null });
    }
    const currentEmail = String(student.parentEmail || '').trim().toLowerCase() || null;
    if (!row.emailWarning && (row.parentEmail || null) !== currentEmail) {
        changes.push({ field: 'parentEmail', label: 'Email phụ huynh', from: student.parentEmail || null, to: row.parentEmail || null });
    }
    // SĐT phụ huynh chỉ bổ sung khi hồ sơ đang trống (giữ hành vi cũ), không ghi đè
    if (row.parentPhoneNumber && !student.parentPhoneNumber) {
        changes.push({ field: 'parentPhoneNumber', label: 'SĐT phụ huynh', from: null, to: row.parentPhoneNumber });
    }
    return changes;
};

// Chuẩn hoá danh sách học sinh frontend gửi lên (đã parse từ Excel):
// bỏ học sinh không "Đang học", dòng thiếu tên và dòng trùng (cùng tên + ngày sinh)
const parseExcelStudentRows = (students) => {
    const seenKeys = new Set();
    const rows = [];
    const skipped = [];
    const inactive = [];

    students.forEach((raw, index) => {
        const rowNumber = Number.isInteger(raw?.rowNumber) ? raw.rowNumber : index + 1;
        const fullName = cleanStudentName(raw?.fullName);
        const studyStatus = String(raw?.studyStatus || '').trim();

        if (!fullName) {
            skipped.push({ rowNumber, fullName: '', reason: 'Thiếu họ tên học sinh' });
            return;
        }
        const DOB = normalizeDOB(raw?.DOB);
        if (!isActiveStudyStatus(studyStatus)) {
            inactive.push({ rowNumber, fullName, DOB, studyStatus: studyStatus || 'Không rõ' });
            return;
        }

        const key = studentMatchKey(fullName, DOB);
        if (seenKeys.has(key)) {
            skipped.push({ rowNumber, fullName, reason: 'Trùng với một dòng khác trong file' });
            return;
        }
        seenKeys.add(key);

        rows.push({
            key,
            nameKey: normalizeStudentName(fullName),
            rowNumber,
            fullName,
            DOB,
            DOBWarning: DOB && !isPlausibleDOB(DOB)
                ? `Ngày sinh trong file (${DOB.split('-').reverse().join('/')}) bất thường`
                : null,
            school: cleanText(raw?.school) || null,
            // Email không phân biệt hoa thường, lưu chữ thường cho thống nhất
            parentEmail: sanitizeStudentEmail(raw?.parentEmail)?.toLowerCase() || null,
            emailWarning: String(raw?.parentEmail || '').trim() && !sanitizeStudentEmail(raw?.parentEmail)
                ? `Email trong file (${String(raw.parentEmail).trim()}) sai định dạng nên không được dùng`
                : null,
            parentPhoneNumber: String(raw?.parentPhoneNumber || '').trim() || null
        });
    });

    return { rows, skipped, inactive };
};

const validateExcelStudentsPayload = (students) => {
    if (!Array.isArray(students) || students.length === 0) {
        const error = new Error('Danh sách học sinh từ file Excel đang trống');
        error.statusCode = 400;
        throw error;
    }
    const parsed = parseExcelStudentRows(students);
    if (parsed.rows.length === 0) {
        const error = new Error('File Excel không có học sinh nào ở trạng thái "Đang học"');
        error.statusCode = 400;
        throw error;
    }
    return parsed;
};

const findClassStudents = (classId, transaction) => db.Student.findAll({
    attributes: ['id', 'fullName', 'DOB', 'school', 'parentEmail', 'parentPhoneNumber'],
    include: [{
        model: db.Class,
        as: 'classes',
        where: { id: classId },
        attributes: [],
        through: { attributes: [] }
    }],
    order: [['fullName', 'ASC']],
    transaction
});

// So khớp các dòng trong file với học sinh đang có trong lớp
const matchRowsInClass = (rows, classStudents) => {
    const byKey = new Map();
    const byName = new Map();
    classStudents.forEach(student => {
        byKey.set(studentMatchKey(student.fullName, student.DOB), student);
        const nameKey = normalizeStudentName(student.fullName);
        // Trùng tên trong lớp -> không dùng riêng tên để so khớp nữa
        byName.set(nameKey, byName.has(nameKey) ? null : student);
    });

    const matched = new Map(); // row.key -> student
    const unmatchedRows = [];
    rows.forEach(row => {
        // Trong phạm vi một lớp, trùng họ tên gần như chắc chắn là cùng một học sinh
        // nên vẫn nhận nếu ngày sinh trong file lệch với hồ sơ đang lưu.
        const student = byKey.get(row.key)
            || byName.get(row.nameKey)
            || findUniqueNearMatch(classStudents, row);
        if (student) {
            matched.set(row.key, student);
        } else {
            unmatchedRows.push(row);
        }
    });

    return { matched, unmatchedRows };
};

const toStudentSummary = (student) => ({
    id: student.id,
    fullName: student.fullName,
    DOB: normalizeDOB(student.DOB)
});

// Chế độ "Tạo buổi học": chỉ đọc danh sách lớp, không tạo/sửa hồ sơ học sinh và không đổi sĩ số.
// Mọi học sinh trong lớp đều có mặt trong buổi học; ai "Đang học" trong file thì có mặt, còn lại vắng.
const buildLessonImportPlan = async (classId, rows, transaction) => {
    const classStudents = await findClassStudents(classId, transaction);
    const { matched, unmatchedRows } = matchRowsInClass(rows, classStudents);

    const presentIds = new Set([...matched.values()].map(student => student.id));
    const roster = classStudents.map(student => ({
        ...toStudentSummary(student),
        attendance: presentIds.has(student.id)
    }));

    return {
        classStudents,
        roster,
        presentIds,
        matchedRows: rows
            .filter(row => matched.has(row.key))
            .map(row => ({
                rowNumber: row.rowNumber,
                fullName: row.fullName,
                DOB: row.DOB,
                student: toStudentSummary(matched.get(row.key))
            })),
        notInClass: unmatchedRows.map(row => ({ rowNumber: row.rowNumber, fullName: row.fullName, DOB: row.DOB }))
    };
};

// Tạo buổi học từ file Excel danh sách học viên (frontend đã parse sẵn thành JSON).
// dryRun = true: chỉ trả về bản xem trước, không ghi gì vào DB.
const createLessonFromExcel = async (req, res) => {
    let t = null;
    try {
        const classId = parseInt(req.params.classId, 10);
        const {
            lessonDate,
            lessonContent = '',
            homeworkList = '',
            students,
            dryRun = false
        } = req.body;

        if (!classId) {
            return res.status(400).json({ message: 'classId không hợp lệ' });
        }
        if (!dryRun && !lessonDate) {
            return res.status(400).json({ message: 'lessonDate là bắt buộc' });
        }

        const { rows, skipped, inactive } = validateExcelStudentsPayload(students);

        if (!dryRun) t = await db.sequelize.transaction();
        const { classroom } = await getManagedClass(req.user.userId, classId, { transaction: t });
        const plan = await buildLessonImportPlan(classId, rows, t);

        const summary = {
            totalRows: students.length,
            activeRows: rows.length,
            inactiveCount: inactive.length,
            classSize: plan.roster.length,
            presentCount: plan.presentIds.size,
            absentCount: plan.roster.length - plan.presentIds.size,
            notInClassCount: plan.notInClass.length,
            skippedCount: skipped.length
        };
        const preview = {
            class: { id: classroom.id, className: classroom.className },
            summary,
            roster: plan.roster,
            matchedRows: plan.matchedRows,
            notInClass: plan.notInClass,
            inactive,
            skipped
        };

        if (dryRun) {
            return res.status(200).json(preview);
        }

        if (plan.presentIds.size === 0) {
            await t.rollback();
            return res.status(400).json({
                message: 'Không có học sinh nào trong file khớp với danh sách lớp. Hãy kiểm tra lại file hoặc lớp đang chọn.',
                ...preview
            });
        }

        const newLesson = await db.Lesson.create({
            lessonContent: lessonContent || '',
            homeworkList: homeworkList || null,
            totalTaskLength: 0, // hook beforeSave tính lại theo homeworkList
            lessonDate
        }, { transaction: t });

        await db.LessonClass.create({
            lessonId: newLesson.id,
            classId
        }, { transaction: t });

        // Giống tạo buổi học thường: snapshot toàn bộ sĩ số lớp vào Lesson_Students,
        // để trợ giảng chấm bài và quản lý gửi mail cho đủ học sinh của lớp
        if (plan.roster.length > 0) {
            await db.LessonStudent.bulkCreate(
                plan.roster.map(student => ({
                    lessonId: newLesson.id,
                    studentId: student.id,
                    attendance: student.attendance
                })),
                { ignoreDuplicates: true, transaction: t }
            );
        }

        await t.commit();

        return res.status(201).json({
            message: `Đã tạo buổi học: ${summary.presentCount} có mặt, ${summary.absentCount} vắng.`,
            lesson: newLesson,
            ...preview
        });
    } catch (error) {
        if (t) await t.rollback();
        console.error('createLessonFromExcel error:', error);
        return sendControllerError(res, error, 'Không thể tạo buổi học từ file Excel');
    }
};

// Chế độ "Cập nhật danh sách lớp": xác định từng dòng trong file sẽ được xử lý thế nào.
// action: 'inClass' (đã trong lớp) | 'link' (hồ sơ có sẵn, thêm vào lớp) | 'create' (tạo hồ sơ mới) | 'skip'
// toRemove: học sinh của lớp không khớp dòng "Đang học" nào trong file
const buildRosterImportPlan = async (classId, rows, inactive, transaction) => {
    const classStudents = await findClassStudents(classId, transaction);
    const { matched, unmatchedRows } = matchRowsInClass(rows, classStudents);

    const systemMatched = new Map(); // row.key -> student đã có trong hệ thống nhưng chưa thuộc lớp
    const nameOnlyKeys = new Set(); // các dòng khớp chỉ theo họ tên (file thiếu ngày sinh)
    if (unmatchedRows.length > 0) {
        // Lấy cả ngày sinh ±1 ngày để bắt được hồ sơ bị lưu lệch ngày từ các lần import trước
        const dobList = [...new Set(
            unmatchedRows
                .filter(r => r.DOB)
                .flatMap(r => [shiftDOB(r.DOB, -1), r.DOB, shiftDOB(r.DOB, 1)])
        )];
        // Postgres so sánh chuỗi chính xác từng byte nên gửi cả dạng dựng sẵn lẫn tổ hợp
        const nameList = [...new Set(
            unmatchedRows.flatMap(r => [r.fullName, r.fullName.normalize('NFD')])
        )];
        const orConditions = [{ fullName: { [db.Sequelize.Op.in]: nameList } }];
        if (dobList.length > 0) orConditions.push({ DOB: { [db.Sequelize.Op.in]: dobList } });

        const candidates = await db.Student.findAll({
            where: { [db.Sequelize.Op.or]: orConditions },
            include: [{
                model: db.Class,
                as: 'classes',
                attributes: ['id', 'className'],
                through: { attributes: [] },
                required: false
            }],
            transaction
        });

        const globalByKey = new Map();
        candidates.forEach(student => {
            const key = studentMatchKey(student.fullName, student.DOB);
            if (!globalByKey.has(key)) globalByKey.set(key, student);
        });

        unmatchedRows.forEach(row => {
            let student = globalByKey.get(row.key) || findUniqueNearMatch(candidates, row);
            // File hay để trống ngày sinh: nhận theo họ tên nếu cả hệ thống chỉ có đúng một hồ sơ trùng tên
            if (!student && !row.DOB) {
                const sameName = candidates.filter(c => normalizeStudentName(c.fullName) === row.nameKey);
                if (sameName.length === 1) {
                    student = sameName[0];
                    nameOnlyKeys.add(row.key);
                }
            }
            if (student) systemMatched.set(row.key, student);
        });
    }

    const rowWarnings = (row) => [
        row.DOBWarning && `${row.DOBWarning}, giữ nguyên ngày sinh cũ`,
        row.emailWarning
    ].filter(Boolean);

    const entries = rows.map(row => {
        const base = {
            row,
            rowNumber: row.rowNumber,
            fullName: row.fullName,
            DOB: row.DOB,
            dobInvalid: !!row.DOBWarning,
            warnings: [],
            changes: []
        };
        if (matched.has(row.key)) {
            return { ...base, action: 'inClass', student: matched.get(row.key), warnings: rowWarnings(row) };
        }
        if (systemMatched.has(row.key)) {
            return {
                ...base,
                action: 'link',
                student: systemMatched.get(row.key),
                warnings: [
                    nameOnlyKeys.has(row.key) && 'Khớp chỉ theo họ tên vì file thiếu ngày sinh, hãy kiểm tra lại',
                    ...rowWarnings(row)
                ].filter(Boolean)
            };
        }
        if (!row.DOB) {
            return { ...base, action: 'skip', reason: 'Học sinh mới nhưng thiếu ngày sinh nên không thể tạo hồ sơ' };
        }
        if (row.DOBWarning) {
            return { ...base, action: 'skip', reason: 'Học sinh mới nhưng ngày sinh bất thường, hãy sửa lại file' };
        }
        return { ...base, action: 'create', warnings: [row.emailWarning].filter(Boolean) };
    });

    // Hai dòng khác nhau trong file có thể cùng khớp một hồ sơ -> chỉ xử lý dòng đầu tiên,
    // tránh thêm vào lớp hai lần hoặc cập nhật hồ sơ bằng hai bộ thông tin khác nhau
    const seenStudentIds = new Set();
    entries.forEach(entry => {
        if (entry.action !== 'inClass' && entry.action !== 'link') return;
        if (seenStudentIds.has(entry.student.id)) {
            entry.action = 'skip';
            entry.reason = 'Trùng hồ sơ với một dòng khác trong file';
            return;
        }
        seenStudentIds.add(entry.student.id);
        entry.changes = computeProfileChanges(entry.student, entry.row);
    });

    // Danh sách lớp lấy theo file: học sinh của lớp không khớp dòng "Đang học" nào sẽ bị xoá khỏi lớp.
    // Đối chiếu thêm với các dòng "Bảo lưu"/"Chờ thanh toán"... chỉ để ghi rõ lý do xoá.
    const { matched: inactiveMatched } = matchRowsInClass(
        inactive.map(r => ({ ...r, key: studentMatchKey(r.fullName, r.DOB), nameKey: normalizeStudentName(r.fullName) })),
        classStudents
    );
    const inactiveByStudentId = new Map();
    inactive.forEach(r => {
        const student = inactiveMatched.get(studentMatchKey(r.fullName, r.DOB));
        if (student && !inactiveByStudentId.has(student.id)) inactiveByStudentId.set(student.id, r);
    });

    const inFileIds = new Set(entries.filter(e => e.action === 'inClass').map(e => e.student.id));
    const toRemove = classStudents
        .filter(student => !inFileIds.has(student.id))
        .map(student => {
            const inactiveRow = inactiveByStudentId.get(student.id);
            return {
                ...toStudentSummary(student),
                reason: inactiveRow
                    ? `Trạng thái "${inactiveRow.studyStatus}" trong file (dòng ${inactiveRow.rowNumber})`
                    : 'Không có trong file'
            };
        });

    return { entries, toRemove, classSize: classStudents.length };
};

const toRosterPreviewEntry = (entry) => ({
    rowNumber: entry.rowNumber,
    fullName: entry.fullName,
    DOB: entry.DOB,
    action: entry.action,
    reason: entry.reason,
    dobInvalid: entry.dobInvalid,
    warnings: entry.warnings,
    changes: entry.changes,
    student: entry.student ? {
        ...toStudentSummary(entry.student),
        classes: (entry.student.classes || []).map(c => ({ id: c.id, className: c.className }))
    } : null
});

const findOpenLessonIds = async (classId, transaction) => {
    const openLessons = await db.Lesson.findAll({
        attributes: ['id'],
        where: { isLocked: false },
        include: [{
            model: db.Class,
            where: { id: classId },
            attributes: [],
            through: { attributes: [] }
        }],
        transaction
    });
    return openLessons.map(lesson => lesson.id);
};

// Cập nhật danh sách lớp theo file Excel: lớp chỉ còn đúng các học sinh "Đang học" trong file.
// - Thêm học sinh chưa có trong lớp (dùng hồ sơ có sẵn hoặc tạo mới)
// - Cập nhật ngày sinh / trường / email theo file
// - Xoá khỏi lớp học sinh không có trong file hoặc không "Đang học" (hồ sơ vẫn giữ),
//   trừ các học sinh quản lý chọn giữ lại (keepStudentIds)
// dryRun = true: chỉ trả về bản xem trước.
const importClassStudentsFromExcel = async (req, res) => {
    let t = null;
    try {
        const classId = parseInt(req.params.classId, 10);
        const { students, dryRun = false, keepStudentIds = [], excludeRowNumbers = [] } = req.body;
        if (!classId) {
            return res.status(400).json({ message: 'classId không hợp lệ' });
        }

        const { rows, skipped, inactive } = validateExcelStudentsPayload(students);

        if (!dryRun) t = await db.sequelize.transaction();
        const { classroom } = await getManagedClass(req.user.userId, classId, { transaction: t });
        const plan = await buildRosterImportPlan(classId, rows, inactive, t);

        const keepIds = new Set((Array.isArray(keepStudentIds) ? keepStudentIds : []).map(Number));
        const removeIds = plan.toRemove.map(s => s.id).filter(id => !keepIds.has(id));

        // Dòng quản lý bỏ chọn: không thêm vào lớp, không tạo hồ sơ và không sửa hồ sơ khớp
        // (hồ sơ khớp có thể là một học sinh khác trùng tên)
        const excludedRows = new Set((Array.isArray(excludeRowNumbers) ? excludeRowNumbers : []).map(Number));
        plan.entries.forEach(entry => {
            if ((entry.action === 'link' || entry.action === 'create') && excludedRows.has(entry.rowNumber)) {
                entry.action = 'excluded';
                entry.reason = 'Quản lý bỏ chọn, không thêm vào lớp';
                entry.changes = [];
            }
        });

        const countBy = (action) => plan.entries.filter(e => e.action === action).length;
        const summary = {
            totalRows: students.length,
            activeRows: rows.length,
            inactiveCount: inactive.length,
            classSize: plan.classSize,
            inClassCount: countBy('inClass'),
            linkCount: countBy('link'),
            createCount: countBy('create'),
            excludedCount: countBy('excluded'),
            updateCount: plan.entries.filter(e => e.changes.length > 0).length,
            removeCount: plan.toRemove.length,
            skippedCount: skipped.length + countBy('skip')
        };
        // Lớp đang có học sinh mà file không khớp em nào -> gần như chắc chắn chọn nhầm file
        const fileMismatch = summary.classSize > 0 && summary.inClassCount === 0;
        const preview = {
            class: { id: classroom.id, className: classroom.className },
            summary,
            fileMismatch,
            entries: plan.entries.map(toRosterPreviewEntry),
            toRemove: plan.toRemove,
            inactive,
            skipped
        };

        if (dryRun) {
            return res.status(200).json(preview);
        }

        if (fileMismatch && removeIds.length > 0) {
            await t.rollback();
            return res.status(400).json({
                message: 'Không có học sinh nào trong file khớp với lớp hiện tại nên hệ thống không xoá học sinh. Hãy kiểm tra lại file hoặc lớp đang chọn.',
                ...preview
            });
        }

        const newStudentIds = [];
        let updatedCount = 0;
        for (const entry of plan.entries) {
            if (entry.changes.length > 0) {
                // Hồ sơ dùng chung giữa các lớp nên thông tin mới cũng hiển thị ở lớp khác của học sinh
                const patch = Object.fromEntries(entry.changes.map(change => [change.field, change.to]));
                await entry.student.update(patch, { transaction: t });
                updatedCount += 1;
            }
            if (entry.action === 'create') {
                const { row } = entry;
                const created = await db.Student.create({
                    fullName: row.fullName,
                    DOB: row.DOB,
                    school: row.school,
                    parentPhoneNumber: row.parentPhoneNumber,
                    parentEmail: row.parentEmail
                }, { transaction: t });
                newStudentIds.push(created.id);
                continue;
            }
            if (entry.action === 'link') {
                newStudentIds.push(entry.student.id);
            }
        }

        const openLessonIds = newStudentIds.length > 0 || removeIds.length > 0
            ? await findOpenLessonIds(classId, t)
            : [];

        if (newStudentIds.length > 0) {
            // Bảng Student_Classes không có unique index; plan đã loại học sinh đang trong lớp
            await db.Student_Classes.bulkCreate(
                newStudentIds.map(studentId => ({ classId, studentId })),
                { transaction: t }
            );

            // Giống "Thêm học sinh vào lớp": học sinh mới cũng có mặt trong các buổi học chưa chốt
            const lessonStudentRows = [];
            for (const lessonId of openLessonIds) {
                for (const studentId of newStudentIds) {
                    lessonStudentRows.push({ lessonId, studentId, attendance: true });
                }
            }
            if (lessonStudentRows.length > 0) {
                await db.LessonStudent.bulkCreate(lessonStudentRows, {
                    ignoreDuplicates: true,
                    transaction: t
                });
            }
        }

        if (removeIds.length > 0) {
            // Giống "Xoá học sinh khỏi lớp": bỏ khỏi lớp và khỏi các buổi học chưa chốt,
            // buổi học đã chốt giữ nguyên để không mất kết quả đã gửi phụ huynh
            await db.Student_Classes.destroy({
                where: { classId, studentId: { [db.Sequelize.Op.in]: removeIds } },
                transaction: t
            });
            if (openLessonIds.length > 0) {
                await db.LessonStudent.destroy({
                    where: {
                        studentId: { [db.Sequelize.Op.in]: removeIds },
                        lessonId: { [db.Sequelize.Op.in]: openLessonIds }
                    },
                    transaction: t
                });
            }
        }

        await t.commit();

        const resultParts = [];
        if (newStudentIds.length > 0) {
            resultParts.push(`thêm ${newStudentIds.length} học sinh vào lớp (tạo mới ${summary.createCount} hồ sơ)`);
        }
        if (updatedCount > 0) resultParts.push(`cập nhật thông tin ${updatedCount} học sinh`);
        if (removeIds.length > 0) resultParts.push(`xoá ${removeIds.length} học sinh khỏi lớp`);

        return res.status(200).json({
            message: resultParts.length > 0
                ? `Đã ${resultParts.join(', ')}.`
                : 'Danh sách lớp và thông tin học sinh đã khớp với file, không có gì cần cập nhật.',
            addedCount: newStudentIds.length,
            updatedCount,
            removedCount: removeIds.length,
            ...preview
        });
    } catch (error) {
        if (t) await t.rollback();
        console.error('importClassStudentsFromExcel error:', error);
        return sendControllerError(res, error, 'Không thể cập nhật danh sách lớp từ file Excel');
    }
};

const getClassStudents = async (req, res) => {
    try {
        const classId = parseInt(req.params.id, 10);
        await getManagedClass(req.user.userId, classId);
        // Lấy lớp và include students qua quan hệ many-to-many
        const cls = await db.Class.findByPk(classId, {
            attributes: ['id', 'className'],
            include: [{
                model: db.Student,
                as: 'students',
                attributes: [
                    'id',
                    'fullName',
                    'DOB',
                    'school',
                    'parentPhoneNumber',
                    'parentEmail'
                ],
                through: { attributes: [] }
            }]
        });

        if (!cls) {
            return res.status(404).json({ message: 'Class not found' });
        }

        return res.status(200).json({
            id: cls.id,
            className: cls.className,
            students: cls.students
        });
    } catch (error) {
        console.error('getClassStudents error:', error);
        return sendControllerError(res, error, 'Internal server error');
    }
};

const getManagerAvailableStudents = async (req, res) => {
    try {
        const classId = parseInt(req.params.classId, 10);
        if (!classId) {
            return res.status(400).json({ message: 'classId is required' });
        }

        await getManagedClass(req.user.userId, classId);

        const assignedRows = await db.Student_Classes.findAll({
            where: { classId },
            attributes: ['studentId']
        });
        const assignedStudentIds = assignedRows.map(row => row.studentId);
        const where = assignedStudentIds.length > 0
            ? { id: { [db.Sequelize.Op.notIn]: assignedStudentIds } }
            : {};

        const students = await db.Student.findAll({
            where,
            attributes: ['id', 'fullName', 'DOB', 'school', 'parentPhoneNumber', 'parentEmail'],
            include: [{
                model: db.Class,
                as: 'classes',
                attributes: ['id', 'className', 'gradeLevel'],
                through: { attributes: [] }
            }],
            order: [['fullName', 'ASC']]
        });

        return res.status(200).json(students);
    } catch (error) {
        console.error('getManagerAvailableStudents error:', error);
        return sendControllerError(res, error, 'Error fetching available students');
    }
};

const addManagerClassStudent = async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
        const classId = parseInt(req.params.classId, 10);
        const studentIds = Array.isArray(req.body.studentIds) ? req.body.studentIds : [req.body.studentId];
        const normalizedStudentIds = [...new Set(
            studentIds
                .map(id => parseInt(id, 10))
                .filter(id => Number.isInteger(id) && id > 0)
        )];

        if (!classId || normalizedStudentIds.length === 0) {
            await t.rollback();
            return res.status(400).json({ message: 'classId and studentId/studentIds are required' });
        }

        const { classroom } = await getManagedClass(req.user.userId, classId, { transaction: t });

        const students = await db.Student.findAll({
            where: { id: { [db.Sequelize.Op.in]: normalizedStudentIds } },
            attributes: ['id'],
            transaction: t
        });
        if (students.length !== normalizedStudentIds.length) {
            await t.rollback();
            return res.status(404).json({ message: 'One or more students were not found' });
        }

        const existingLinks = await db.Student_Classes.findAll({
            where: {
                classId,
                studentId: { [db.Sequelize.Op.in]: normalizedStudentIds }
            },
            attributes: ['studentId'],
            transaction: t
        });
        const existingIds = new Set(existingLinks.map(link => link.studentId));
        const newStudentIds = normalizedStudentIds.filter(id => !existingIds.has(id));

        if (newStudentIds.length > 0) {
            await db.Student_Classes.bulkCreate(
                newStudentIds.map(studentId => ({ classId, studentId })),
                { transaction: t }
            );

            const openLessons = await db.Lesson.findAll({
                attributes: ['id'],
                where: { isLocked: false },
                include: [{
                    model: db.Class,
                    where: { id: classId },
                    attributes: [],
                    through: { attributes: [] }
                }],
                transaction: t
            });

            const lessonStudentRows = [];
            for (const lesson of openLessons) {
                for (const studentId of newStudentIds) {
                    lessonStudentRows.push({ lessonId: lesson.id, studentId, attendance: true });
                }
            }

            if (lessonStudentRows.length > 0) {
                await db.LessonStudent.bulkCreate(lessonStudentRows, {
                    ignoreDuplicates: true,
                    transaction: t
                });
            }
        }

        await t.commit();
        return res.status(200).json({
            message: 'Students added to class successfully',
            class: {
                id: classroom.id,
                className: classroom.className,
                gradeLevel: classroom.gradeLevel
            },
            addedStudentIds: newStudentIds,
            skippedStudentIds: [...existingIds]
        });
    } catch (error) {
        await t.rollback();
        console.error('addManagerClassStudent error:', error);
        return sendControllerError(res, error, 'Error adding students to class');
    }
};

const removeManagerClassStudent = async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
        const classId = parseInt(req.params.classId, 10);
        const studentId = parseInt(req.params.studentId, 10);

        if (!classId || !studentId) {
            await t.rollback();
            return res.status(400).json({ message: 'classId and studentId are required' });
        }

        await getManagedClass(req.user.userId, classId, { transaction: t });

        const deleted = await db.Student_Classes.destroy({
            where: { classId, studentId },
            transaction: t
        });

        if (!deleted) {
            await t.rollback();
            return res.status(404).json({ message: 'Student is not assigned to this class' });
        }

        const openLessons = await db.Lesson.findAll({
            attributes: ['id'],
            where: { isLocked: false },
            include: [{
                model: db.Class,
                where: { id: classId },
                attributes: [],
                through: { attributes: [] }
            }],
            transaction: t
        });

        const openLessonIds = openLessons.map(lesson => lesson.id);
        if (openLessonIds.length > 0) {
            await db.LessonStudent.destroy({
                where: {
                    studentId,
                    lessonId: { [db.Sequelize.Op.in]: openLessonIds }
                },
                transaction: t
            });
        }

        await t.commit();
        return res.status(200).json({ message: 'Student removed from class successfully' });
    } catch (error) {
        await t.rollback();
        console.error('removeManagerClassStudent error:', error);
        return sendControllerError(res, error, 'Error removing student from class');
    }
};

//Điểm danh
const updateStudentAttendance = async (req, res) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);
        const studentId = parseInt(req.params.studentId, 10);
        const { attendance } = req.body || {}; // true/false
        if (typeof attendance !== 'boolean' || !Number.isInteger(studentId)) {
            return res.status(400).json({ message: 'Dữ liệu điểm danh không hợp lệ.' });
        }

        // Chỉ cập nhật học sinh có trong snapshot của buổi; KHÔNG upsert
        // (upsert thêm học sinh lạ vào buổi → bị gửi nhầm mail kết quả cho phụ huynh)
        const [affected] = await db.LessonStudent.update(
            { attendance },
            { where: { lessonId, studentId } }
        );
        if (affected === 0) {
            return res.status(404).json({ message: 'Học sinh không có trong danh sách buổi học.' });
        }

        return res.status(200).json({ message: 'Cập nhật điểm danh thành công' });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ message: 'Lỗi server khi cập nhật điểm danh' });
    }
};

//Lấy thông tin buổi học
const getLessonDetail = async (req, res) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);
        const classId = parseInt(req.params.classId, 10);

        const [classInfo, currentLesson] = await Promise.all([
            db.Class.findByPk(classId, { attributes: ['className'] }),
            db.Lesson.findByPk(lessonId)
        ]);

        if (!currentLesson) {
            return res.status(404).json({ message: 'Lesson not found' });
        }

        return res.status(200).json({
            id: currentLesson.id,
            className: classInfo ? classInfo.className : `Lớp ${classId}`,
            lessonContent: currentLesson.lessonContent,
            lessonDate: currentLesson.lessonDate,

            // BTVN tuần sau (văn bản tự do)
            nextHomework: currentLesson.nextHomework || '',

            // Tổng số BTVN của buổi hiện tại
            totalTaskLength: Number(currentLesson.totalTaskLength ?? 0),

            isLocked: Boolean(currentLesson.isLocked),

            // Nội dung buổi trước: người dùng tự điền cho từng buổi
            previousLessonContent: currentLesson.previousLessonContent || '',

            // Đổi dòng này: Tổng số BTVN lấy theo bài hiện tại (hiện tại đang hotfix, tên biến bị sai nghĩa để frontend ko chỉnh nhiều)
            previousHomeworkCount: Number(currentLesson.totalTaskLength ?? 0)
        });

    } catch (error) {
        console.error('getLessonDetail error:', error);
        return res.status(500).json({ error: 'Internal server error' });
    }
};

// Manager chỉnh sửa thông tin buổi học - PUT /manager/classes/:classId/lessons/:lessonId
// Body (mỗi trường đều tùy chọn): lessonContent, previousLessonContent, totalTaskLength, nextHomework
const updateLessonDetail = async (req, res) => {
    const classId = parseInt(req.params.classId, 10);
    const lessonId = parseInt(req.params.lessonId, 10);
    if (!Number.isInteger(classId) || !Number.isInteger(lessonId)) {
        return res.status(400).json({ message: 'classId và lessonId không hợp lệ' });
    }

    const { lessonContent, previousLessonContent, totalTaskLength, nextHomework } = req.body || {};

    if (lessonContent !== undefined && typeof lessonContent !== 'string') {
        return res.status(400).json({ message: 'Nội dung bài học phải là văn bản.' });
    }
    if (previousLessonContent !== undefined && typeof previousLessonContent !== 'string') {
        return res.status(400).json({ message: 'Nội dung buổi trước phải là văn bản.' });
    }
    if (nextHomework !== undefined && typeof nextHomework !== 'string') {
        return res.status(400).json({ message: 'BTVN tuần sau phải là văn bản.' });
    }
    let taskCount;
    if (totalTaskLength !== undefined) {
        taskCount = Number(totalTaskLength);
        if (!Number.isInteger(taskCount) || taskCount < 0 || taskCount > 500) {
            return res.status(400).json({ message: 'Tổng số BTVN phải là số nguyên từ 0 đến 500.' });
        }
    }

    const t = await db.sequelize.transaction();
    try {
        const link = await db.LessonClass.findOne({ where: { lessonId, classId }, transaction: t });
        const lesson = link ? await db.Lesson.findByPk(lessonId, { transaction: t }) : null;
        if (!lesson) {
            await t.rollback();
            return res.status(404).json({ message: 'Không tìm thấy buổi học trong lớp này' });
        }

        if (previousLessonContent !== undefined) lesson.previousLessonContent = previousLessonContent.trim() || null;
        if (lessonContent !== undefined) lesson.lessonContent = lessonContent.trim();
        if (nextHomework !== undefined) lesson.nextHomework = nextHomework.trim();

        if (taskCount !== undefined) {
            const tasks = (lesson.homeworkList || '')
                .split(',').map(s => s.trim()).filter(Boolean);
            if (tasks.length === 0) {
                // Chưa có danh sách bài tập: chỉ lưu tổng số (trợ giảng sẽ thấy "Bài 1..N")
                lesson.totalTaskLength = taskCount;
            } else {
                // Có danh sách bài tập: cắt bớt hoặc bổ sung "Bài k" cho khớp số lượng,
                // hook beforeSave sẽ tính lại totalTaskLength từ danh sách.
                const adjusted = tasks.slice(0, taskCount);
                for (let i = adjusted.length; i < taskCount; i++) adjusted.push(`Bài ${i + 1}`);
                lesson.homeworkList = adjusted.join(', ');
            }
        }
        await lesson.save({ transaction: t });

        await t.commit();
        return res.status(200).json({
            message: 'Cập nhật thông tin buổi học thành công!',
            lessonContent: lesson.lessonContent,
            nextHomework: lesson.nextHomework || '',
            totalTaskLength: Number(lesson.totalTaskLength ?? 0)
        });
    } catch (error) {
        await t.rollback();
        console.error('updateLessonDetail error:', error);
        return res.status(500).json({ message: 'Lỗi server khi cập nhật buổi học' });
    }
};

//Chốt kết quả buổi học
const toggleLessonLock = async (req, res) => {
    try {
        const { lessonId } = req.params;
        const lesson = await db.Lesson.findByPk(lessonId);

        if (!lesson) {
            return res.status(404).json({ message: 'Lesson not found' });
        }

        // Client gửi trạng thái mong muốn { isLocked: true|false } để thao tác idempotent
        // (giao diện cũ/tab khác đã chốt rồi thì bấm "Chốt" không bị đảo thành mở khoá).
        // Không gửi body thì giữ hành vi cũ: đảo trạng thái.
        const desired = req.body?.isLocked;
        if (desired !== undefined && typeof desired !== 'boolean') {
            return res.status(400).json({ message: 'isLocked phải là true/false' });
        }
        const newStatus = typeof desired === 'boolean' ? desired : !lesson.isLocked;

        await lesson.update({ isLocked: newStatus });

        return res.status(200).json({
            message: newStatus ? 'Đã chốt kết quả buổi học' : 'Đã mở khóa buổi học',
            isLocked: newStatus
        });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: 'Lỗi server' });
    }
};

// Diễn giải lỗi SMTP thường gặp sang tiếng Việt để quản lý biết vì sao mail không gửi được
const describeMailError = (err) => {
    const code = err?.code;
    const responseCode = Number(err?.responseCode);
    if (code === "EAUTH") return "Máy chủ mail từ chối đăng nhập (sai cấu hình SMTP)";
    if (["ETIMEDOUT", "ECONNECTION", "ESOCKET", "EDNS", "ECONNRESET"].includes(code)) {
        return "Không kết nối được tới máy chủ mail, hãy gửi lại sau";
    }
    if (responseCode === 550 || responseCode === 553 || responseCode === 501 || code === "EENVELOPE") {
        return "Địa chỉ email bị từ chối hoặc không tồn tại, hãy kiểm tra lại email phụ huynh";
    }
    if (responseCode === 552) return "Mail quá lớn (file bài chấm đính kèm quá nặng)";
    if (responseCode >= 400 && responseCode < 500) {
        return "Máy chủ mail tạm thời từ chối (có thể do gửi quá nhanh), hãy gửi lại sau";
    }
    if (/status code|fetch|ENOTFOUND/i.test(err?.message || "")) {
        return "Không tải được file bài chấm để đính kèm";
    }
    return "Lỗi không xác định khi gửi mail";
};

// POST /manager/classes/:classId/lessons/:lessonId/send-results-emails?offset=0&limit=5
// Thêm &studentId=... để chỉ gửi riêng cho 1 học sinh (dùng khi gửi lại mail bị lỗi)
// &templateId=... = template công ty (CMATH, GOMATH, EDUHUB...) quản lý chọn; bỏ trống thì dùng lesson-result.hbs
const sendLessonResultsEmails = async (req, res) => {
    try {
        const classId = parseInt(req.params.classId, 10);
        const lessonId = parseInt(req.params.lessonId, 10);

        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 10);
        const onlyStudentId = req.query.studentId ? parseInt(req.query.studentId, 10) : null;
        const templateId = req.query.templateId ? parseInt(req.query.templateId, 10) : null;

        const [lesson, cls, template] = await Promise.all([
            db.Lesson.findByPk(lessonId),
            db.Class.findByPk(classId, { attributes: ["id", "className"] }),
            templateId ? db.EmailTemplate.findByPk(templateId) : null,
        ]);

        if (!lesson) return res.status(404).json({ message: "Lesson not found" });
        if (!cls) return res.status(404).json({ message: "Class not found" });
        if (templateId && !template) {
            return res.status(400).json({ message: "Template mail đã chọn không còn tồn tại, hãy chọn lại." });
        }

        if (!lesson.isLocked) {
            return res.status(400).json({
                message: "Buổi học chưa chốt, không thể gửi email.",
            });
        }

        const [lessonStudentRows, [perfRows]] = await Promise.all([
            // Chỉ gửi cho học sinh có mặt, học sinh vắng không nhận mail
            db.LessonStudent.findAll({
                where: { lessonId, attendance: true },
                order: [["studentId", "ASC"]],
            }),

            db.sequelize.query(
                `
                SELECT
                    sp.id,
                    sp."doneTask",
                    sp."totalScore",
                    sp."incorrectTasks",
                    sp."missingTasks",
                    sp.presentation,
                    sp.skills,
                    sp.comment,
                    sps."studentId"
                FROM "StudentPerformances" sp
                INNER JOIN "StudentPerformance_Lessons" spl
                    ON spl."studentPerformanceId" = sp.id
                INNER JOIN "StudentPerformance_Students" sps
                    ON sps."studentPerformanceId" = sp.id
                WHERE spl."lessonId" = :lessonId
                ORDER BY sp.id DESC
                `,
                { replacements: { lessonId } }
            )
        ]);

        const lessonStudentIds = lessonStudentRows.map(r => r.studentId);
        const gradedFileUrlByStudentId = new Map(
            lessonStudentRows.filter(r => r.gradedFileUrl).map(r => [r.studentId, r.gradedFileUrl])
        );

        const allStudents = lessonStudentIds.length > 0
            ? await db.Student.findAll({
                where: { id: { [db.Sequelize.Op.in]: lessonStudentIds } },
                attributes: ["id", "fullName", "parentEmail", "parentPhoneNumber", "school"]
            })
            : [];

        const studentMap = new Map(allStudents.map(s => [s.id, s]));

        // Giữ thứ tự ổn định theo LessonStudent
        let orderedStudents = lessonStudentIds
            .map(id => studentMap.get(id))
            .filter(Boolean);

        if (onlyStudentId) {
            orderedStudents = orderedStudents.filter(s => s.id === onlyStudentId);
            if (orderedStudents.length === 0) {
                return res.status(400).json({
                    message: "Học sinh này vắng hoặc không thuộc buổi học, không thể gửi email.",
                });
            }
            if (!orderedStudents[0].parentEmail) {
                return res.status(400).json({
                    message: `Học sinh ${orderedStudents[0].fullName} chưa có email phụ huynh.`,
                });
            }
        }

        const totalStudents = orderedStudents.length;

        // Chỉ lấy 1 batch nhỏ trong request này
        const batchStudents = orderedStudents.slice(offset, offset + limit);

        const previousLessonContent = lesson.previousLessonContent || "Không có";

        const perfByStudentId = new Map();
        for (const row of perfRows) {
            if (!perfByStudentId.has(row.studentId)) {
                perfByStudentId.set(row.studentId, row);
            }
        }

        // Số ý làm đúng nhiều nhất / ít nhất trong lớp ở buổi này (chỉ tính học sinh có mặt)
        const presentIds = new Set(lessonStudentIds);
        const classScores = [...perfByStudentId.values()]
            .filter(p => presentIds.has(p.studentId) && p.totalScore !== null)
            .map(p => Number(p.totalScore))
            .filter(Number.isFinite);
        const classMaxScore = classScores.length ? Math.max(...classScores) : "-";
        const classMinScore = classScores.length ? Math.min(...classScores) : "-";

        const totalTaskLength = lesson.totalTaskLength ?? 0;
        const withYPrefix = (text) => (text === "-" ? text : `ý ${text}`);

        let skippedNoEmail = 0;
        let withGradedFile = 0;
        const mailItems = [];
        const skippedStudents = [];

        // Thông tin học sinh kèm theo kết quả lỗi/bỏ qua để quản lý biết ai cần gửi lại
        const studentInfo = (s) => ({
            studentId: s.id,
            fullName: s.fullName,
            email: s.parentEmail || null,
            parentPhoneNumber: s.parentPhoneNumber || null,
            school: s.school || null,
        });

        for (const s of batchStudents) {
            const to = s.parentEmail;

            if (!to) {
                skippedNoEmail++;
                skippedStudents.push(studentInfo(s));
                continue;
            }

            const perf = perfByStudentId.get(s.id) || null;

            // File PDF bài đã chấm (trợ giảng upload lên Cloudinary): nodemailer tự tải từ link khi gửi
            const gradedFileUrl = gradedFileUrlByStudentId.get(s.id);
            const attachments = gradedFileUrl
                ? [{
                    filename: `Bài chấm - ${safeStr(s.fullName, `HS ${s.id}`)} - ${formatDateVN(lesson.lessonDate).replace(/\//g, "-")}.pdf`,
                    href: gradedFileUrl,
                    contentType: "application/pdf",
                }]
                : [];
            if (gradedFileUrl) withGradedFile++;

            const data = {
                hasGradedFile: Boolean(gradedFileUrl),
                mail: to,
                name: safeStr(s.fullName, "-"),
                day: formatDateVN(lesson.lessonDate),
                class: safeStr(cls.className, `Lớp ${classId}`),
                content: safeStr(lesson.lessonContent, "Chưa cập nhật"),
                // Chưa có nhận xét mà cũng chưa nộp BTVN (chưa chấm, hoặc 0 bài làm/0 bài đúng)
                // thì ghi rõ cho phụ huynh, khớp với cột Nhận xét trên trang quản lý
                comment: safeStr(
                    perf?.comment,
                    !perf || (!perf.doneTask && !perf.totalScore) ? "Con chưa nộp bài tập về nhà." : "-"
                ),

                previousContent: safeStr(previousLessonContent, "-"),
                totalTaskLength: safeStr(totalTaskLength, "0"),
                // Chưa có dữ liệu chấm bài => coi như chưa làm gì: 0 bài làm, 0 bài đúng, thiếu toàn bộ BTVN
                doneTask: `${perf?.doneTask ?? 0}/${totalTaskLength}`,
                totalScore: `${perf?.totalScore ?? 0}/${perf?.doneTask ?? 0} ý`,
                inCorrectTasks: withYPrefix(jsonToText(perf?.incorrectTasks)),
                missingTasks: perf ? withYPrefix(jsonToText(perf.missingTasks)) : "Toàn bộ BTVN",
                presentation: safeStr(perf?.presentation, "-"),
                skills: safeStr(perf?.skills, "-"),
                classMaxScore,
                classMinScore,
            };

            mailItems.push({
                to,
                subject: renderSubject(template, data),
                meta: { ...studentInfo(s), hasGradedFile: Boolean(gradedFileUrl) },
                attachments,
                data,
            });
        }

        const sendResults = await sendLessonResultEmailsBatch(mailItems, template);

        let sent = 0;
        let failed = 0;
        let notSavedToSent = 0;
        const errors = [];
        const sentStudentIds = [];

        sendResults.forEach((r, i) => {
            if (r.status === "fulfilled") {
                sent++;
                sentStudentIds.push(mailItems[i].meta.studentId);
                if (r.value?.savedToSent === false) notSavedToSent++;
            } else {
                failed++;
                console.error(`sendLessonResultsEmails: lỗi gửi mail cho HS ${mailItems[i].meta.studentId}:`, r.reason);
                errors.push({
                    ...mailItems[i].meta,
                    reason: describeMailError(r.reason),
                    error: r.reason?.message || "unknown error"
                });
            }
        });

        const nextOffset = offset + limit;
        const hasMore = nextOffset < totalStudents;

        return res.status(200).json({
            message: "Đã xử lý một batch email.",
            batch: {
                offset,
                limit,
                processed: batchStudents.length,
                nextOffset,
                hasMore,
            },
            totalStudents,
            stats: {
                sent,
                failed,
                skippedNoEmail,
                notSavedToSent,
                withGradedFile,
            },
            errors,
            skippedStudents,
            sentStudentIds,
        });

    } catch (error) {
        console.error("sendLessonResultsEmails error:", error);
        return res.status(500).json({
            message: "Internal server error",
            error: error.message
        });
    }
};

//trợ giảng test nội quy — đáp án dùng chung với assistantController (utils/quizAnswerKey)
const { QUIZ_ANSWER_KEY, QUIZ_QUESTION_COUNT } = require("../utils/quizAnswerKey");

const isEmail = (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

const submitQuizAnswers = async (req, res) => {
    try {
        const { fullName, contact, submittedAt, answers } = req.body || {};

        if (!Array.isArray(answers) || answers.length === 0) {
            return res.status(400).json({ message: "Invalid payload: answers is required." });
        }
        // Chặn payload phình to (mail gửi đi chứa toàn bộ câu trả lời)
        if (answers.length > QUIZ_QUESTION_COUNT) {
            return res.status(400).json({ message: "Invalid payload: too many answers." });
        }

        // 1) mail quản lý (fixed)
        const adminTo = process.env.QUIZ_TO_EMAIL;
        if (!adminTo) {
            return res.status(500).json({ message: "Missing QUIZ_TO_EMAIL in env." });
        }

        const subjectAdmin = process.env.QUIZ_SUBJECT || "[CMATH EDUCATION] Quiz nội quy - Submission";

        const submissionData = {
            fullName: safeStr(fullName, "-"),
            contact: safeStr(contact, "-"),
            submittedAt: safeStr(submittedAt, new Date().toISOString()),
            answers: answers.map((a, idx) => ({
                no: idx + 1,
                questionText: safeStr(a.questionText, ""),
                chosenOptionId: safeStr(a.chosenOptionId, ""),
                chosenOptionText: safeStr(a.chosenOptionText, ""),
            })),
        };

        // 2) chấm điểm trên server (answer key)
        const details = answers.map((a, idx) => {
            const qid = safeStr(a.questionId, "");
            const chosenId = safeStr(a.chosenOptionId, "");
            const correctOptionId = QUIZ_ANSWER_KEY[qid]; // undefined nếu qid sai
            const ok = Boolean(correctOptionId) && chosenId === correctOptionId;

            return {
                no: idx + 1,
                questionId: qid,
                questionText: safeStr(a.questionText, ""),
                chosenOptionId: chosenId,
                chosenOptionText: safeStr(a.chosenOptionText, ""),
                correctOptionId: correctOptionId || "?",
                isCorrect: ok,
            };
        });

        const totalCount = details.length;
        const correctCount = details.reduce((acc, d) => acc + (d.isCorrect ? 1 : 0), 0);
        const percent = totalCount ? Math.round((correctCount * 100) / totalCount) : 0;

        const wrongAnswers = details.filter((d) => !d.isCorrect);

        // 3) gửi mail kết quả về email TÀI KHOẢN đang đăng nhập (không dùng "contact" tự nhập,
        //    tránh biến endpoint thành nơi gửi mail tới địa chỉ bất kỳ bằng SMTP công ty)
        const account = await db.User.findByPk(req.user.userId, { attributes: ["email"] });
        const userEmail = account && isEmail(account.email) ? account.email : null;
        const subjectUser = process.env.QUIZ_RESULT_SUBJECT || "[CMATH EDUCATION] Kết quả Quiz nội quy";

        const resultData = {
            fullName: safeStr(fullName, "-"),
            submittedAt: safeStr(submittedAt, new Date().toISOString()),
            totalCount,
            correctCount,
            percent,
            hasWrong: wrongAnswers.length > 0,
            wrongAnswers,
        };

        // 4) send
        // - Luôn gửi admin
        // - Gửi user nếu có email hợp lệ
        const tasks = [
            sendQuizSubmissionEmail({ to: adminTo, subject: subjectAdmin, data: submissionData }),
        ];

        if (userEmail) {
            tasks.push(sendQuizResultEmail({ to: userEmail, subject: subjectUser, data: resultData }));
        }

        await Promise.all(tasks);

        return res.status(200).json({
            message: "Recorded",
            sentToUser: Boolean(userEmail),
        });
    } catch (error) {
        console.error("submitQuizAnswers error:", error);
        return res.status(500).json({ message: "Internal server error", error: error.message });
    }
};

const getManagerDashboardStats = async (req, res) => {
    try {
        const managerId = req.user.userId;
        const gradeLevels = await getManagerGradeLevels(managerId);

        const classes = await db.Class.findAll({
            where: { gradeLevel: gradeLevelWhere(gradeLevels) },
            attributes: ['id', 'className']
        });

        const empty = (classCount = 0, totalStudents = 0) => ({
            summary: { classCount, totalStudents, totalLessons: 0, overallAvgScore: null },
            classNames: classes.map(c => c.className),
            scoreData: [],
            attendanceData: []
        });

        if (classes.length === 0) return res.status(200).json(empty());

        const classIds = classes.map(c => c.id);

        // Lưu ý: Postgres fold identifier không quote về chữ thường nên mọi cột
        // camelCase và tên bảng đều phải đặt trong dấu nháy kép.
        const [[studentCountRows], [allLessonRows]] = await Promise.all([
            db.sequelize.query(
                `SELECT COUNT(DISTINCT "studentId") AS total FROM "Student_Classes" WHERE "classId" IN (:classIds)`,
                { replacements: { classIds } }
            ),
            // Lấy tất cả buổi học của các lớp, sắp xếp mới nhất trước
            db.sequelize.query(`
                SELECT lc."classId", l.id AS "lessonId", l."lessonDate"
                FROM "Lesson_Classes" lc
                JOIN "Lessons" l ON l.id = lc."lessonId"
                WHERE lc."classId" IN (:classIds)
                ORDER BY l."lessonDate" DESC
            `, { replacements: { classIds } })
        ]);
        const totalStudents = parseInt(studentCountRows[0]?.total) || 0;

        // Giữ lại 2 buổi học gần nhất của mỗi lớp
        const lessonsByClass = new Map();
        for (const row of allLessonRows) {
            if (!lessonsByClass.has(row.classId)) lessonsByClass.set(row.classId, []);
            const arr = lessonsByClass.get(row.classId);
            if (arr.length < 2) arr.push(row);
        }

        const targetLessonIds = [...lessonsByClass.values()].flat().map(r => r.lessonId);
        if (targetLessonIds.length === 0) return res.status(200).json(empty(classes.length, totalStudents));

        // Điểm danh + điểm trung bình theo buổi học và lớp (2 query độc lập, chạy song song)
        const [[attendanceRows], [scoreRows]] = await Promise.all([
            db.sequelize.query(`
                SELECT ls."lessonId", lc."classId",
                    COUNT(*) AS total,
                    SUM(CASE WHEN ls.attendance THEN 1.0 ELSE 0 END) AS present
                FROM "Lesson_Students" ls
                JOIN "Lesson_Classes" lc ON lc."lessonId" = ls."lessonId"
                WHERE ls."lessonId" IN (:lessonIds) AND lc."classId" IN (:classIds)
                GROUP BY ls."lessonId", lc."classId"
            `, { replacements: { lessonIds: targetLessonIds, classIds } }),
            db.sequelize.query(`
                SELECT spl."lessonId", lc."classId",
                    AVG(CAST(sp."totalScore" AS FLOAT)) AS "avgScore"
                FROM "StudentPerformance_Lessons" spl
                JOIN "StudentPerformances" sp ON sp.id = spl."studentPerformanceId"
                JOIN "Lesson_Classes" lc ON lc."lessonId" = spl."lessonId"
                WHERE spl."lessonId" IN (:lessonIds) AND lc."classId" IN (:classIds)
                GROUP BY spl."lessonId", lc."classId"
            `, { replacements: { lessonIds: targetLessonIds, classIds } })
        ]);

        const attendanceMap = new Map(
            attendanceRows.map(r => [`${r.classId}_${r.lessonId}`,
            r.total > 0 ? Math.round((r.present / r.total) * 100) : null
            ])
        );
        const scoreMap = new Map(
            scoreRows.map(r => [`${r.classId}_${r.lessonId}`,
            r.avgScore != null ? Math.round(parseFloat(r.avgScore) * 10) / 10 : null
            ])
        );

        // Tính ISO week và nhãn "dd/MM" (thứ Hai của tuần)
        const getWeekKey = (dateStr) => {
            // Lấy ngày theo giờ VN, vì lessonDate 00:00 giờ VN là 17:00 UTC hôm trước
            const [y, m, d] = toVNYmd(dateStr);
            const date = new Date(y, m - 1, d);
            const thu = new Date(date);
            thu.setDate(date.getDate() + 3 - (date.getDay() + 6) % 7);
            const week1 = new Date(thu.getFullYear(), 0, 4);
            const weekNum = 1 + Math.round(((thu.getTime() - week1.getTime()) / 86400000 - 3 + (week1.getDay() + 6) % 7) / 7);
            const monday = new Date(date);
            monday.setDate(date.getDate() - (date.getDay() + 6) % 7);
            const label = `${String(monday.getDate()).padStart(2, '0')}/${String(monday.getMonth() + 1).padStart(2, '0')}`;
            // Đệm 2 chữ số để sort chuỗi đúng thứ tự ("2026-09" < "2026-10")
            return { key: `${thu.getFullYear()}-${String(weekNum).padStart(2, '0')}`, label };
        };

        // Gán mỗi lessonId vào tuần tương ứng
        const lessonWeekMap = new Map();
        const weekLabelMap = new Map();
        for (const rows of lessonsByClass.values()) {
            for (const r of rows) {
                const { key, label } = getWeekKey(r.lessonDate);
                lessonWeekMap.set(r.lessonId, key);
                if (!weekLabelMap.has(key)) weekLabelMap.set(key, label);
            }
        }

        // Lấy 2 tuần gần nhất
        const last2WeekKeys = [...weekLabelMap.keys()].sort().slice(-2);

        const buildChartData = (dataMap) =>
            last2WeekKeys.map(weekKey => {
                const obj = { week: weekLabelMap.get(weekKey) };
                for (const cls of classes) {
                    const lesson = (lessonsByClass.get(cls.id) || [])
                        .find(l => lessonWeekMap.get(l.lessonId) === weekKey);
                    obj[cls.className] = lesson
                        ? (dataMap.get(`${cls.id}_${lesson.lessonId}`) ?? null)
                        : null;
                }
                return obj;
            });

        const allScores = scoreRows.map(r => parseFloat(r.avgScore)).filter(v => !isNaN(v));
        const overallAvgScore = allScores.length > 0
            ? Math.round((allScores.reduce((s, v) => s + v, 0) / allScores.length) * 10) / 10
            : null;

        return res.status(200).json({
            summary: { classCount: classes.length, totalStudents, totalLessons: targetLessonIds.length, overallAvgScore },
            classNames: classes.map(c => c.className),
            scoreData: buildChartData(scoreMap),
            attendanceData: buildChartData(attendanceMap)
        });
    } catch (error) {
        console.error('getManagerDashboardStats error:', error);
        return sendControllerError(res, error, 'Error fetching dashboard stats');
    }
};

// ---------------------------------------------------------------------------
// Chặn truy cập chéo khối: middleware cho các route /manager/... có classId / lessonId.
// Trước đây vài route (danh sách buổi, kết quả buổi học, điểm danh, chốt, gửi mail)
// chỉ kiểm tra role MANAGER nên quản lý khối 6 vẫn đọc/sửa được lớp khối 9.
// ---------------------------------------------------------------------------

// Lớp lấy từ req.params[paramName] (hoặc req.body.classId) phải thuộc khối của quản lý.
// Nếu route có cả :lessonId thì buổi học đó cũng phải thuộc lớp này.
const ensureManagedClass = (paramName = 'classId') => async (req, res, next) => {
    try {
        const classId = parseInt(req.params[paramName] ?? req.body?.classId, 10);
        if (!Number.isInteger(classId)) {
            return res.status(400).json({ message: 'classId không hợp lệ' });
        }
        await getManagedClass(req.user.userId, classId);

        if (req.params.lessonId !== undefined) {
            const lessonId = parseInt(req.params.lessonId, 10);
            const link = Number.isInteger(lessonId)
                ? await db.LessonClass.findOne({ where: { lessonId, classId }, attributes: ['lessonId'] })
                : null;
            if (!link) {
                return res.status(404).json({ message: 'Không tìm thấy buổi học trong lớp này' });
            }
        }
        return next();
    } catch (error) {
        return sendControllerError(res, error, 'Không có quyền với lớp này');
    }
};

// Route chỉ có :lessonId (điểm danh, chốt kết quả): buổi học phải thuộc 1 lớp trong khối của quản lý.
const ensureManagedLesson = async (req, res, next) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);
        if (!Number.isInteger(lessonId)) {
            return res.status(400).json({ message: 'lessonId không hợp lệ' });
        }
        const gradeLevels = parseGradeLevels(await getManagerGradeLevels(req.user.userId));
        // Không có khối nào => không khớp (IN ('') không trùng gradeLevel thật)
        const [rows] = await db.sequelize.query(`
            SELECT 1 FROM "Lesson_Classes" lc
            JOIN "Classes" c ON c.id = lc."classId"
            WHERE lc."lessonId" = :lessonId AND c."gradeLevel" IN (:gradeLevels)
            LIMIT 1
        `, { replacements: { lessonId, gradeLevels: gradeLevels.length ? gradeLevels : [''] } });
        if (rows.length === 0) {
            return res.status(404).json({ message: 'Không tìm thấy buổi học trong khối bạn quản lý' });
        }
        return next();
    } catch (error) {
        return sendControllerError(res, error, 'Không có quyền với buổi học này');
    }
};

// ---------------------------------------------------------------------------
// Tổng quan BTVN của khối - GET /manager/homework-overview?gradeLevel=7&weeks=8
//
// Trả dữ liệu dạng "thô gọn" (buổi học + từng ô học sinh x buổi), frontend tự
// tổng hợp thành biểu đồ xu hướng, phân bố, heatmap và danh sách cần chú ý.
// Lý do: cùng một bộ dữ liệu phục vụ nhiều góc nhìn/bộ lọc mà không phải gọi lại API.
//
// Quy ước:
//   - Tỉ lệ đúng  = totalScore / totalTaskLength (chuẩn hoá vì mỗi buổi số ý khác nhau)
//   - Đã nộp     = có performance và (doneTask > 0 hoặc totalScore > 0)
//   - Buổi "đã chấm" (graded) = đã chốt hoặc có ít nhất 1 học sinh có điểm.
//   - Chỉ buổi ĐÃ CHỐT mới kết luận HS "chưa nộp"; buổi chưa chốt thì HS chưa có điểm
//     coi là "chưa có điểm" (frontend xử lý) để không báo động sai khi trợ giảng đang chấm dở.
// ---------------------------------------------------------------------------
const getHomeworkOverview = async (req, res) => {
    try {
        const managerId = req.user.userId;
        const allGrades = await getManagerGradeLevels(managerId);

        const requestedGrade = req.query.gradeLevel ? String(req.query.gradeLevel).trim() : '';
        if (requestedGrade && !allGrades.some(g => g.toLowerCase() === requestedGrade.toLowerCase())) {
            return res.status(403).json({ message: 'Bạn không quản lý khối này.' });
        }
        const gradeFilter = requestedGrade ? [requestedGrade] : allGrades;
        const weeks = Math.min(Math.max(parseInt(req.query.weeks, 10) || 8, 1), 52);

        const classes = await db.Class.findAll({
            where: { gradeLevel: gradeLevelWhere(gradeFilter) },
            attributes: ['id', 'className', 'gradeLevel'],
            order: [['className', 'ASC']]
        });

        const base = {
            grades: allGrades,
            gradeLevel: requestedGrade || null,
            weeks,
            classes: classes.map(c => ({ id: c.id, className: c.className, gradeLevel: c.gradeLevel })),
            lessons: [],
            students: [],
            records: []
        };
        if (classes.length === 0) return res.status(200).json(base);

        const classIds = classes.map(c => c.id);
        const since = new Date(Date.now() - weeks * 7 * 24 * 60 * 60 * 1000);

        const [lessonRows] = await db.sequelize.query(`
            SELECT l.id, lc."classId", l."lessonDate", l."totalTaskLength", l."isLocked"
            FROM "Lesson_Classes" lc
            JOIN "Lessons" l ON l.id = lc."lessonId"
            WHERE lc."classId" IN (:classIds) AND l."lessonDate" >= :since
            ORDER BY l."lessonDate" ASC, l.id ASC
        `, { replacements: { classIds, since } });

        if (lessonRows.length === 0) return res.status(200).json(base);
        const lessonIds = lessonRows.map(l => l.id);

        const [[attendanceRows], [perfRows]] = await Promise.all([
            db.sequelize.query(`
                SELECT ls."lessonId", ls."studentId", ls.attendance
                FROM "Lesson_Students" ls
                WHERE ls."lessonId" IN (:lessonIds)
            `, { replacements: { lessonIds } }),
            db.sequelize.query(`
                SELECT spl."lessonId", sps."studentId", sp."doneTask", sp."totalScore"
                FROM "StudentPerformance_Lessons" spl
                JOIN "StudentPerformances" sp ON sp.id = spl."studentPerformanceId"
                JOIN "StudentPerformance_Students" sps ON sps."studentPerformanceId" = sp.id
                WHERE spl."lessonId" IN (:lessonIds)
            `, { replacements: { lessonIds } })
        ]);

        // Gộp điểm danh + điểm vào 1 ô (lessonId, studentId)
        const cells = new Map();
        const keyOf = (l, s) => `${l}_${s}`;
        for (const r of attendanceRows) {
            cells.set(keyOf(r.lessonId, r.studentId), {
                lessonId: r.lessonId, studentId: r.studentId,
                attendance: Boolean(r.attendance), doneTask: null, totalScore: null
            });
        }
        const gradedLessons = new Set();
        for (const r of perfRows) {
            const k = keyOf(r.lessonId, r.studentId);
            // Học sinh có điểm nhưng không còn trong snapshot buổi học: vẫn giữ để không mất dữ liệu
            const cell = cells.get(k) || {
                lessonId: r.lessonId, studentId: r.studentId,
                attendance: true, doneTask: null, totalScore: null
            };
            // Nếu lỡ có 2 bản ghi performance cho cùng ô thì giữ bản có điểm cao hơn
            const done = r.doneTask == null ? null : Number(r.doneTask);
            const score = r.totalScore == null ? null : Number(r.totalScore);
            if (cell.totalScore == null || (score ?? -1) > cell.totalScore) {
                cell.doneTask = done;
                cell.totalScore = score;
            }
            cells.set(k, cell);
            if ((done ?? 0) > 0 || (score ?? 0) > 0) gradedLessons.add(r.lessonId);
        }

        const studentIds = [...new Set([...cells.values()].map(c => c.studentId))];
        const students = studentIds.length
            ? await db.Student.findAll({
                where: { id: { [db.Sequelize.Op.in]: studentIds } },
                attributes: ['id', 'fullName']
            })
            : [];

        return res.status(200).json({
            ...base,
            lessons: lessonRows.map(l => {
                const [y, m, d] = toVNYmd(l.lessonDate);
                return {
                    id: l.id,
                    classId: l.classId,
                    // Ngày theo giờ VN dạng YYYY-MM-DD để frontend nhóm tuần không lệch múi giờ
                    date: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
                    totalTasks: Number(l.totalTaskLength) || 0,
                    isLocked: Boolean(l.isLocked),
                    graded: Boolean(l.isLocked) || gradedLessons.has(l.id)
                };
            }),
            students: students
                .map(s => ({ id: s.id, fullName: s.fullName }))
                .sort((a, b) => a.fullName.localeCompare(b.fullName, 'vi')),
            // [lessonId, studentId, attendance(0/1), doneTask|null, totalScore|null]
            records: [...cells.values()].map(c => [
                c.lessonId, c.studentId, c.attendance ? 1 : 0, c.doneTask, c.totalScore
            ])
        });
    } catch (error) {
        console.error('getHomeworkOverview error:', error);
        return sendControllerError(res, error, 'Lỗi khi tải tổng quan BTVN');
    }
};

// incorrectTasks / missingTasks lưu JSON: [] | ["b1","b2"] | "b1; b2" | "\"b1\"" -> chuỗi gọn hoặc null
const tasksToText = (value) => {
    if (value === null || value === undefined) return null;
    let v = value;
    if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { /* chuỗi thường */ }
    }
    const text = Array.isArray(v) ? v.map(x => String(x).trim()).filter(Boolean).join('; ') : String(v);
    const cleaned = text.replace(/"/g, '').trim();
    return cleaned || null;
};

// ---------------------------------------------------------------------------
// Toàn bộ kết quả BTVN của 1 học sinh - GET /manager/students/:studentId/homework
// Chỉ gồm các buổi thuộc lớp trong khối của quản lý (không giới hạn thời gian).
// Mỗi buổi kèm TB tỉ lệ đúng của lớp để quản lý so sánh.
// ---------------------------------------------------------------------------
const getStudentHomework = async (req, res) => {
    try {
        const studentId = parseInt(req.params.studentId, 10);
        if (!Number.isInteger(studentId)) {
            return res.status(400).json({ message: 'studentId không hợp lệ' });
        }
        const gradeLevels = parseGradeLevels(await getManagerGradeLevels(req.user.userId));
        const grades = gradeLevels.length ? gradeLevels : [''];

        const [student, [classRows], [perfRows], [rosterRows]] = await Promise.all([
            db.Student.findByPk(studentId, {
                attributes: ['id', 'fullName', 'DOB', 'school', 'parentPhoneNumber', 'parentEmail']
            }),
            // Lớp hiện tại của học sinh trong khối của quản lý
            db.sequelize.query(`
                SELECT c.id, c."className", c."gradeLevel"
                FROM "Student_Classes" sc JOIN "Classes" c ON c.id = sc."classId"
                WHERE sc."studentId" = :studentId AND c."gradeLevel" IN (:grades)
                ORDER BY c."className"
            `, { replacements: { studentId, grades } }),
            db.sequelize.query(`
                SELECT spl."lessonId", sp."doneTask", sp."totalScore", sp."incorrectTasks", sp."missingTasks",
                       sp.presentation, sp.skills, sp.comment
                FROM "StudentPerformance_Students" sps
                JOIN "StudentPerformances" sp ON sp.id = sps."studentPerformanceId"
                JOIN "StudentPerformance_Lessons" spl ON spl."studentPerformanceId" = sp.id
                WHERE sps."studentId" = :studentId
            `, { replacements: { studentId } }),
            db.sequelize.query(`
                SELECT ls."lessonId", ls.attendance, ls."gradedFileUrl", ls."gradedFileName"
                FROM "Lesson_Students" ls WHERE ls."studentId" = :studentId
            `, { replacements: { studentId } })
        ]);

        if (!student) return res.status(404).json({ message: 'Không tìm thấy học sinh' });

        const lessonIds = [...new Set([...perfRows, ...rosterRows].map(r => r.lessonId))];
        const [lessonRows] = lessonIds.length
            ? await db.sequelize.query(`
                SELECT l.id, l."lessonDate", l."totalTaskLength", l."isLocked", l."lessonContent",
                       c.id AS "classId", c."className"
                FROM "Lessons" l
                JOIN "Lesson_Classes" lc ON lc."lessonId" = l.id
                JOIN "Classes" c ON c.id = lc."classId"
                WHERE l.id IN (:lessonIds) AND c."gradeLevel" IN (:grades)
                ORDER BY l."lessonDate" DESC, l.id DESC
            `, { replacements: { lessonIds, grades } })
            : [[]];

        // Học sinh không thuộc lớp nào và không có buổi nào trong khối => không lộ thông tin
        if (classRows.length === 0 && lessonRows.length === 0) {
            return res.status(404).json({ message: 'Học sinh không thuộc khối bạn quản lý' });
        }

        // TB lớp mỗi buổi: trung bình điểm của các HS đã nộp (doneTask > 0 hoặc totalScore > 0)
        const visibleLessonIds = lessonRows.map(l => l.id);
        const [avgRows] = visibleLessonIds.length
            ? await db.sequelize.query(`
                SELECT spl."lessonId", AVG(CAST(sp."totalScore" AS FLOAT)) AS "avgScore", COUNT(*) AS submitted
                FROM "StudentPerformance_Lessons" spl
                JOIN "StudentPerformances" sp ON sp.id = spl."studentPerformanceId"
                WHERE spl."lessonId" IN (:lessonIds) AND (sp."doneTask" > 0 OR sp."totalScore" > 0)
                GROUP BY spl."lessonId"
            `, { replacements: { lessonIds: visibleLessonIds } })
            : [[]];

        const perfMap = new Map();
        for (const p of perfRows) {
            const prev = perfMap.get(p.lessonId);
            if (!prev || Number(p.totalScore ?? -1) > Number(prev.totalScore ?? -1)) perfMap.set(p.lessonId, p);
        }
        const rosterMap = new Map(rosterRows.map(r => [r.lessonId, r]));
        const avgMap = new Map(avgRows.map(r => [r.lessonId, Number(r.avgScore)]));

        return res.status(200).json({
            student: {
                id: student.id,
                fullName: student.fullName,
                DOB: student.DOB,
                school: student.school,
                parentPhoneNumber: student.parentPhoneNumber,
                parentEmail: student.parentEmail
            },
            classes: classRows,
            lessons: lessonRows.map(l => {
                const [y, m, d] = toVNYmd(l.lessonDate);
                const p = perfMap.get(l.id) || null;
                const r = rosterMap.get(l.id) || null;
                const totalTasks = Number(l.totalTaskLength) || 0;
                const avgScore = avgMap.get(l.id);
                return {
                    lessonId: l.id,
                    classId: l.classId,
                    className: l.className,
                    date: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
                    lessonContent: l.lessonContent || '',
                    totalTasks,
                    isLocked: Boolean(l.isLocked),
                    attendance: r ? Boolean(r.attendance) : true,
                    inRoster: Boolean(r),
                    gradedFile: r && r.gradedFileUrl ? { url: r.gradedFileUrl, name: r.gradedFileName } : null,
                    classAvgRate: avgScore !== undefined && totalTasks > 0 ? Math.min(avgScore / totalTasks, 1) : null,
                    performance: p ? {
                        doneTask: p.doneTask == null ? null : Number(p.doneTask),
                        totalScore: p.totalScore == null ? null : Number(p.totalScore),
                        incorrectTasks: tasksToText(p.incorrectTasks),
                        missingTasks: tasksToText(p.missingTasks),
                        presentation: p.presentation || null,
                        skills: p.skills || null,
                        comment: p.comment || null
                    } : null
                };
            })
        });
    } catch (error) {
        console.error('getStudentHomework error:', error);
        return sendControllerError(res, error, 'Lỗi khi tải kết quả BTVN của học sinh');
    }
};

// ---------------------------------------------------------------------------
// Quản lý sửa kết quả BTVN của 1 học sinh trong 1 buổi
// PUT /manager/classes/:classId/lessons/:lessonId/students/:studentId/performance
// (route đã qua ensureManagedClass: lớp thuộc khối của quản lý và buổi thuộc lớp)
// Body: { doneTask, totalScore, incorrectTasks, missingTasks, presentation, skills, comment }
// Buổi đã chốt thì phải mở khóa trước (giống trợ giảng), vì mail kết quả gửi theo dữ liệu đã chốt.
// ---------------------------------------------------------------------------
const EVALUATION_VALUES = ['Tốt', 'Khá', 'Trung bình', 'Yếu'];

const updateStudentPerformance = async (req, res) => {
    const lessonId = parseInt(req.params.lessonId, 10);
    const studentId = parseInt(req.params.studentId, 10);
    if (!Number.isInteger(lessonId) || !Number.isInteger(studentId)) {
        return res.status(400).json({ message: 'lessonId và studentId không hợp lệ' });
    }

    const body = req.body || {};
    const doneTask = Number(body.doneTask);
    const totalScore = Number(body.totalScore);
    const optText = (v, max) => {
        if (v === undefined || v === null) return null;
        if (typeof v !== 'string') throw Object.assign(new Error('Dữ liệu văn bản không hợp lệ.'), { statusCode: 400 });
        const s = v.trim();
        if (s.length > max) throw Object.assign(new Error(`Nội dung quá dài (tối đa ${max} ký tự).`), { statusCode: 400 });
        return s || null;
    };

    try {
        const lesson = await db.Lesson.findByPk(lessonId, { attributes: ['id', 'isLocked', 'totalTaskLength'] });
        if (!lesson) return res.status(404).json({ message: 'Không tìm thấy buổi học' });
        if (lesson.isLocked) {
            return res.status(409).json({ message: 'Buổi học đã chốt kết quả. Hãy mở khóa trước khi sửa điểm.' });
        }
        const lessonStudent = await db.LessonStudent.findOne({ where: { lessonId, studentId } });
        if (!lessonStudent) {
            return res.status(404).json({ message: 'Học sinh không có trong danh sách buổi học.' });
        }

        const totalTasks = Number(lesson.totalTaskLength) || 0;
        const maxTasks = totalTasks > 0 ? totalTasks : 500;
        if (!Number.isInteger(doneTask) || doneTask < 0 || doneTask > maxTasks) {
            return res.status(400).json({ message: `Số BTVN đã làm phải là số nguyên từ 0 đến ${maxTasks}.` });
        }
        if (!Number.isFinite(totalScore) || totalScore < 0 || totalScore > doneTask) {
            return res.status(400).json({ message: 'Số BTVN làm đúng phải từ 0 đến số bài đã làm.' });
        }
        // Điểm thành phần là bội của 0,25 (0 / 0,25 / 0,5 / 0,75 / 1)
        if (Math.abs(totalScore * 4 - Math.round(totalScore * 4)) > 1e-9) {
            return res.status(400).json({ message: 'Số BTVN làm đúng phải là bội của 0,25.' });
        }

        const presentation = optText(body.presentation, 255);
        const skills = optText(body.skills, 255);
        if (presentation && !EVALUATION_VALUES.includes(presentation)) {
            return res.status(400).json({ message: 'Trình bày phải là Tốt / Khá / Trung bình / Yếu.' });
        }
        if (skills && !EVALUATION_VALUES.includes(skills)) {
            return res.status(400).json({ message: 'Kỹ năng phải là Tốt / Khá / Trung bình / Yếu.' });
        }
        const values = {
            doneTask,
            totalScore,
            // Cùng định dạng trợ giảng đang lưu: chuỗi "1; 3; 5"
            incorrectTasks: optText(body.incorrectTasks, 2000) ?? '',
            missingTasks: optText(body.missingTasks, 2000) ?? '',
            presentation,
            skills,
            comment: optText(body.comment, 10000)
        };

        const t = await db.sequelize.transaction();
        try {
            // Xếp hàng với các request lưu cùng (buổi, học sinh) — xem utils/performanceLock
            await lockLessonStudent(db.sequelize, lessonId, studentId, t);
            const existing = await db.StudentPerformance.findOne({
                include: [
                    { model: db.Student, where: { id: studentId }, attributes: [], through: { attributes: [] } },
                    { model: db.Lesson, where: { id: lessonId }, attributes: [], through: { attributes: [] } }
                ],
                transaction: t
            });
            let record;
            if (existing) {
                record = await existing.update(values, { transaction: t });
            } else {
                record = await db.StudentPerformance.create(values, { transaction: t });
                await db.StudentPerformanceLesson.create({ studentPerformanceId: record.id, lessonId }, { transaction: t });
                await db.StudentPerformanceStudent.create({ studentPerformanceId: record.id, studentId }, { transaction: t });
            }
            await t.commit();
            return res.status(200).json({
                message: 'Đã lưu kết quả của học sinh.',
                performance: {
                    doneTask: record.doneTask,
                    totalScore: record.totalScore,
                    incorrectTasks: record.incorrectTasks,
                    missingTasks: record.missingTasks,
                    presentation: record.presentation,
                    skills: record.skills,
                    comment: record.comment
                }
            });
        } catch (error) {
            await t.rollback();
            throw error;
        }
    } catch (error) {
        console.error('updateStudentPerformance error:', error);
        return sendControllerError(res, error, 'Lỗi khi lưu kết quả của học sinh');
    }
};

module.exports = {
    updateStudentPerformance,
    ensureManagedClass,
    ensureManagedLesson,
    getHomeworkOverview,
    getStudentHomework,
    getManagerInfo,
    createManager,
    updateManager,
    deleteManager,
    getManagerClasses,
    createLesson,
    deleteLesson,
    updateLessonDetail,
    createLessonFromExcel,
    importClassStudentsFromExcel,
    getClassStudents,
    getManagerAvailableStudents,
    addManagerClassStudent,
    removeManagerClassStudent,
    updateStudentAttendance,
    getLessonDetail,
    toggleLessonLock,
    sendLessonResultsEmails,
    submitQuizAnswers,
    getManagerDashboardStats
};
