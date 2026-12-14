const bcrypt = require('bcrypt');
import db from '../models/index';
import CRUDservice from '../services/CRUDservice';
import { getClassCounts } from '../utils/classCounts';
// Lazy-load để cold start không phải nạp SDK AI / nodemailer khi request không dùng đến
const aiService = {
    generateComment: (...args) => require('../services/aiService').generateComment(...args)
};
const sendAssistantCodeEmail = (...args) => require('../services/emailService').sendAssistantCodeEmail(...args);
import { getManagerGradeLevels, gradeLevelWhere } from '../utils/managerGrades';
import {
    uploadGradedPdf,
    createGradedUploadSignature,
    verifyDirectGradedUpload,
    destroyGradedFile,
    fixVietnameseFileName
} from '../services/gradedFileService';

const isValidEmail = (s) => typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// 1 quản lý có thể phụ trách nhiều khối nên kiểm tra theo danh sách khối
const ensureManagerCanManageClass = async (req, classId) => {
    if (req.user?.role !== 'MANAGER') return;

    const gradeLevels = await getManagerGradeLevels(req.user.userId);
    const classroom = await db.Class.findOne({
        where: { id: classId, gradeLevel: gradeLevelWhere(gradeLevels) },
        attributes: ['id']
    });

    if (!classroom) {
        const error = new Error('Bạn chỉ có thể phân công trợ giảng cho lớp thuộc khối mình quản lý.');
        error.statusCode = 403;
        throw error;
    }
};

const sendControllerError = (res, error, fallbackMessage) => {
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({ message: error.message || fallbackMessage });
};

// Đáp án chuẩn bài test nội quy trợ giảng (đồng bộ với REACTJS/src/app/quiz/page.tsx).
// Chấm ở server để không bypass được bằng cách gọi thẳng API.
const { QUIZ_ANSWER_KEY } = require('../utils/quizAnswerKey');
const { lockLessonStudent } = require('../utils/performanceLock');

// ---------------------------------------------------------------------------
// Phân quyền theo phân công: trợ giảng chỉ thao tác trên lớp mình được gán (Class_Assistants).
// requireRole('ASSISTANT') chỉ kiểm vai trò, nên mọi route có :classId / :lessonId
// phải đi qua 1 trong các middleware dưới đây.
// ---------------------------------------------------------------------------
const isAssignedToClass = async (assistantId, classId) => {
    const row = await db.Class_Assistant.findOne({
        where: { classId, assistantId },
        attributes: ['classId']
    });
    return Boolean(row);
};

// Lớp lấy từ req.params[paramName] phải được phân công cho trợ giảng;
// nếu route có :lessonId thì buổi học đó cũng phải thuộc lớp này.
const ensureAssignedClass = (paramName = 'classId') => async (req, res, next) => {
    try {
        const classId = parseInt(req.params[paramName], 10);
        if (!Number.isInteger(classId)) {
            return res.status(400).json({ message: 'classId không hợp lệ' });
        }
        if (!(await isAssignedToClass(req.user.userId, classId))) {
            return res.status(403).json({ message: 'Bạn không được phân công vào lớp này.' });
        }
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
        console.error('ensureAssignedClass error:', error);
        return res.status(500).json({ message: 'Lỗi kiểm tra quyền với lớp học' });
    }
};

// Route chỉ có :lessonId: buổi học phải thuộc 1 lớp được phân công cho trợ giảng.
const ensureAssignedLesson = async (req, res, next) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);
        if (!Number.isInteger(lessonId)) {
            return res.status(400).json({ message: 'lessonId không hợp lệ' });
        }
        const [rows] = await db.sequelize.query(`
            SELECT 1 FROM "Lesson_Classes" lc
            JOIN "Class_Assistants" ca ON ca."classId" = lc."classId"
            WHERE lc."lessonId" = :lessonId AND ca."assistantId" = :assistantId
            LIMIT 1
        `, { replacements: { lessonId, assistantId: req.user.userId } });
        if (rows.length === 0) {
            return res.status(404).json({ message: 'Không tìm thấy buổi học trong lớp bạn được phân công' });
        }
        return next();
    } catch (error) {
        console.error('ensureAssignedLesson error:', error);
        return res.status(500).json({ message: 'Lỗi kiểm tra quyền với buổi học' });
    }
};

// Trợ giảng chưa kích hoạt (status !== 1, chưa qua test nội quy) không được dùng các API nghiệp vụ.
// Frontend có AssistantGuard nhưng chỉ đọc localStorage nên phải chặn cả ở server.
const requireActiveAssistant = async (req, res, next) => {
    try {
        const assistant = await db.Assistant.findByPk(req.user.userId, { attributes: ['userId', 'status'] });
        if (!assistant) {
            return res.status(404).json({ message: 'Không tìm thấy trợ giảng.' });
        }
        if (assistant.status !== 1) {
            return res.status(403).json({ message: 'Tài khoản trợ giảng chưa được kích hoạt. Vui lòng hoàn thành bài test nội quy.' });
        }
        return next();
    } catch (error) {
        console.error('requireActiveAssistant error:', error);
        return res.status(500).json({ message: 'Lỗi kiểm tra trạng thái tài khoản' });
    }
};

// Kiểm tra số liệu chấm bài: số nguyên/số thực không âm, không vượt số ý của buổi.
// Trả về chuỗi lỗi hoặc null nếu hợp lệ.
const validatePerformanceNumbers = ({ doneTask, totalScore }, totalTaskLength) => {
    const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
    if (doneTask !== undefined && doneTask !== null) {
        if (!isNum(doneTask) || !Number.isInteger(doneTask) || doneTask < 0) return 'Số bài đã làm không hợp lệ.';
        if (Number.isInteger(totalTaskLength) && totalTaskLength > 0 && doneTask > totalTaskLength) {
            return `Số bài đã làm vượt quá số bài của buổi (${totalTaskLength}).`;
        }
    }
    if (totalScore !== undefined && totalScore !== null) {
        if (!isNum(totalScore) || totalScore < 0) return 'Số bài đúng không hợp lệ.';
        if (isNum(doneTask) && totalScore > doneTask) return 'Số bài đúng không được lớn hơn số bài đã làm.';
    }
    return null;
};
// Số câu đúng tối thiểu để được cấp mã kích hoạt
const QUIZ_PASS_THRESHOLD = 20;

// Đếm số câu trả lời đúng từ answers gửi lên ({ q1: 'c', q2: 'd', ... })
const scoreQuiz = (answers) => {
    if (!answers || typeof answers !== 'object') return 0;
    let correct = 0;
    for (const [questionId, correctOptionId] of Object.entries(QUIZ_ANSWER_KEY)) {
        if (answers[questionId] === correctOptionId) correct += 1;
    }
    return correct;
};

// Trang admin: lấy thông tin trợ giảng kèm lớp
const getAssistantInfo = async (req, res) => {
    try {
        const assistants = await db.Assistant.findAll({
            attributes: ['userId', 'fullName', 'phoneNumber'],
            include: [
                {
                    model: db.User,
                    as: 'user',
                    attributes: ['email']
                },
                {
                    model: db.Class,
                    as: 'classes',
                    attributes: ['id', 'className', 'gradeLevel'],
                    through: { attributes: [] }
                }
            ]
        });

        const result = assistants.map(a => ({
            userId: a.userId,
            fullName: a.fullName,
            phoneNumber: a.phoneNumber,
            email: a.user?.email || null,
            classes: a.classes || []
        }));

        return res.status(200).json(result);
    } catch (error) {
        console.error('getAssistantInfo error:', error);
        return sendControllerError(res, error, 'Error fetching assistant data.');
    }
};

const createAssistant = async (req, res) => {
    try {
        const { fullName, email, phoneNumber, password } = req.body;
        if (!fullName || !email || !password) {
            return res.status(400).json({ message: 'Vui lòng nhập đầy đủ thông tin.' });
        }

        const hashed = await bcrypt.hash(password, 10);
        const user = await db.User.create({ email, password: hashed, roleId: 4 });
        const assistant = await db.Assistant.create({
            userId: user.userId,
            fullName,
            phoneNumber
        });

        return res.status(201).json({
            message: 'Tạo trợ giảng thành công!',
            assistant: {
                userId: assistant.userId,
                fullName: assistant.fullName,
                phoneNumber: assistant.phoneNumber,
                email: user.email
            }
        });
    } catch (error) {
        console.error('createAssistant error:', error);
        return res.status(500).json({ message: error.message || 'Internal server error' });
    }
};

const postClassAssistantCRUD = async (req, res) => {
    const { classId, assistantId } = req.body;
    if (!classId || !assistantId) {
        return res.status(400).json({ message: 'Class ID and Assistant ID are required.' });
    }
    try {
        await ensureManagerCanManageClass(req, classId);
        let result = await CRUDservice.createClassAssistant({ classId, assistantId });
        return res.status(200).json({ message: result });
    } catch (e) {
        console.error(e);
        return sendControllerError(res, e, 'Error assigning class to assistant.');
    }
};

const postDeleteClassAssistantCRUD = async (req, res) => {
    const { classId, assistantId } = req.body;
    if (!classId || !assistantId) {
        return res.status(400).json({ message: 'Class ID and Assistant ID are required.' });
    }
    try {
        await ensureManagerCanManageClass(req, classId);
        let result = await CRUDservice.deleteClassAssistant({ classId, assistantId });
        return res.status(200).json({ message: result });
    } catch (e) {
        console.error(e);
        return sendControllerError(res, e, 'Error removing class from assistant.');
    }
};

let postAssistantDeleteCRUD = async (req, res) => {
    const { id } = req.params;
    if (!id) {
        return res.status(400).json({ message: 'Assistant ID is required.' });
    }

    try {
        await CRUDservice.deleteAssistant(id);
        return res.status(200).json({ message: 'Assistant deleted successfully!' });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ message: e.message || 'Error deleting assistant.' });
    }
};

let updateAssistant = async (req, res) => {
    let assistantId = req.params.id;
    let data = req.body;

    if (!assistantId) {
        return res.status(400).json({ message: 'Assistant ID is required.' });
    }

    try {
        let updatedAssistant = await CRUDservice.updateAssistantData(assistantId, data);
        return res.status(200).json(updatedAssistant);
    } catch (e) {
        console.error(e);
        return res.status(500).json({ message: e.message || 'Error updating assistant.' });
    }
};

// ===== Kích hoạt tài khoản trợ giảng (làm test -> nhận mã qua email -> nhập mã) =====

// Bước 1: trợ giảng làm xong bài test, gửi mã 6 số về email tuỳ chọn
const requestVerificationCode = async (req, res) => {
    try {
        if (req.user.role !== 'ASSISTANT') {
            return res.status(403).json({ message: 'Chỉ trợ giảng mới có thể thực hiện thao tác này.' });
        }

        const { email, answers } = req.body;
        if (!isValidEmail(email)) {
            return res.status(400).json({ message: 'Vui lòng nhập email hợp lệ để nhận mã.' });
        }

        const assistant = await db.Assistant.findByPk(req.user.userId);
        if (!assistant) {
            return res.status(404).json({ message: 'Không tìm thấy trợ giảng.' });
        }
        if (assistant.status === 1) {
            return res.status(400).json({ message: 'Tài khoản đã được kích hoạt, không cần nhập mã.' });
        }

        // Chấm bài test: phải đúng tối thiểu QUIZ_PASS_THRESHOLD câu mới được cấp mã
        const totalQuestions = Object.keys(QUIZ_ANSWER_KEY).length;
        const correctCount = scoreQuiz(answers);
        if (correctCount < QUIZ_PASS_THRESHOLD) {
            return res.status(400).json({
                message: `Bạn mới trả lời đúng ${correctCount}/${totalQuestions} câu. Cần đúng tối thiểu ${QUIZ_PASS_THRESHOLD} câu để nhận mã kích hoạt. Vui lòng xem lại và làm lại bài test.`,
                correctCount,
                totalQuestions,
                passThreshold: QUIZ_PASS_THRESHOLD,
                passed: false
            });
        }

        // Sinh mã 6 chữ số, lưu lại để đối chiếu
        const code = String(Math.floor(100000 + Math.random() * 900000));
        await assistant.update({ verifyCode: code });

        await sendAssistantCodeEmail({
            to: email,
            subject: process.env.ASSISTANT_CODE_SUBJECT || '[CMATH EDUCATION] Mã kích hoạt tài khoản trợ giảng',
            data: { fullName: assistant.fullName, code },
        });

        return res.status(200).json({ message: 'Đã gửi mã xác thực về email của bạn.' });
    } catch (error) {
        console.error('requestVerificationCode error:', error);
        return res.status(500).json({ message: error.message || 'Lỗi khi gửi mã xác thực.' });
    }
};

// Bước 2: trợ giảng nhập mã, đúng thì status = 1 -> được dùng web
const verifyAssistantCode = async (req, res) => {
    try {
        if (req.user.role !== 'ASSISTANT') {
            return res.status(403).json({ message: 'Chỉ trợ giảng mới có thể thực hiện thao tác này.' });
        }

        const { code } = req.body;
        if (!code) {
            return res.status(400).json({ message: 'Vui lòng nhập mã xác thực.' });
        }

        const assistant = await db.Assistant.findByPk(req.user.userId);
        if (!assistant) {
            return res.status(404).json({ message: 'Không tìm thấy trợ giảng.' });
        }
        if (assistant.status === 1) {
            return res.status(200).json({ message: 'Tài khoản đã được kích hoạt.', status: 1 });
        }
        if (!assistant.verifyCode || String(code).trim() !== assistant.verifyCode) {
            return res.status(400).json({ message: 'Mã xác thực không đúng. Vui lòng kiểm tra lại email.' });
        }

        await assistant.update({ status: 1, verifyCode: null });

        return res.status(200).json({ message: 'Kích hoạt tài khoản thành công!', status: 1 });
    } catch (error) {
        console.error('verifyAssistantCode error:', error);
        return res.status(500).json({ message: error.message || 'Lỗi khi xác thực mã.' });
    }
};

//trang trợ giảng
const getAssistantClasses = async (req, res) => {
    try {
        const assistantId = req.user.userId;

        // Tìm trợ giảng & lấy kèm các lớp + lịch.
        // Sĩ số / số buổi đếm riêng bằng getClassCounts để tránh join tích Descartes.
        const assistant = await db.Assistant.findByPk(assistantId, {
            include: [{
                model: db.Class,
                as: 'classes',
                attributes: ['id', 'className', 'gradeLevel'],
                through: { attributes: [] },
                include: [{
                    model: db.ClassSchedule,
                    as: 'classSchedule',
                    attributes: ['study_day', 'start_time', 'end_time']
                }]
            }]
        });

        if (!assistant) {
            return res.status(404).json({ message: 'Assistant not found' });
        }

        const { studentCounts, lessonCounts } = await getClassCounts(assistant.classes.map(c => c.id));

        // Chuyển lớp về dạng gọn gửi cho FE
        const result = assistant.classes.map(c => ({
            id: c.id,
            className: c.className,
            gradeLevel: c.gradeLevel,
            studentsCount: studentCounts.get(c.id) ?? 0,
            assignmentsCount: lessonCounts.get(c.id) ?? 0,
            schedule: c.classSchedule           // null nếu chưa có
                ? {
                    study_day: c.classSchedule.study_day,
                    start_time: c.classSchedule.start_time,
                    end_time: c.classSchedule.end_time
                }
                : null
        }));

        return res.status(200).json(result);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ message: 'Error fetching assistant classes' });
    }
};

const getClassStudentDetail = async (req, res) => {
    try {
        const classId = parseInt(req.params.id, 10);

        const classDetail = await db.Class.findByPk(classId, {
            include: [
                {
                    model: db.Student,
                    as: 'students',
                    attributes: ['id', 'fullName', 'DOB', 'school'],
                    required: false, // returns the class even if there are no students
                    through: { attributes: [] }
                },
                {
                    model: db.ClassSchedule,
                    as: 'classSchedule',
                    attributes: ['study_day', 'start_time', 'end_time'],
                    required: false
                }
            ]
        });


        if (!classDetail) {
            return res.status(404).json({ message: 'Class not found' });
        }

        // Nếu students là null, gán thành một mảng rỗng để tránh lỗi `.map()`
        const response = {
            ...classDetail.toJSON(),
            students: classDetail.students || []
        };

        return res.status(200).json(response);
    } catch (e) {
        console.error("❌ Error fetching class details:", e);
        return res.status(500).json({ message: 'Error fetching class details' });
    }
};

const getAssistantLessons = async (req, res) => {
    try {
        const classId = parseInt(req.params.id, 10);
        let classroom = await db.Class.findByPk(classId, {
            include: [
                {
                    model: db.Lesson,
                    as: 'lessons',
                    attributes: ['id', 'lessonContent', 'nextHomework', 'totalTaskLength', 'lessonDate', 'isLocked'],
                }
            ],
            // Buổi học mới nhất lên đầu, cũ nhất xuống cuối
            order: [
                [{ model: db.Lesson, as: 'lessons' }, 'lessonDate', 'DESC'],
                [{ model: db.Lesson, as: 'lessons' }, 'id', 'DESC']
            ]
        });

        if (!classroom) {
            return res.status(404).json({ message: 'Class not found' });
        }
        return res.status(200).json(classroom.lessons);
    } catch (e) {
        console.error(e);
        return res.status(500).json({ message: 'Error fetching lessons' });
    }
};

const getLessonStudentsPerformance = async (req, res) => {
    try {
        const classId = parseInt(req.params.id, 10);
        const lessonId = parseInt(req.params.lessonId, 10);

        // Lấy danh sách học sinh từ snapshot trong Lesson_Students (tại thời điểm tạo buổi học)
        const lessonStudentRows = await db.LessonStudent.findAll({
            where: { lessonId }
        });

        if (lessonStudentRows.length === 0) {
            return res.status(200).json([]);
        }

        const studentIds = lessonStudentRows.map(ls => ls.studentId);

        // Map attendance theo studentId
        const lessonStudentMap = {};
        lessonStudentRows.forEach(ls => {
            lessonStudentMap[ls.studentId] = ls;
        });

        // Thông tin học sinh + StudentPerformance: 2 query độc lập, chạy song song
        // Trợ giảng không được xem thông tin liên hệ phụ huynh (chỉ manager mới có)
        const canSeeParentInfo = req.user?.role !== 'ASSISTANT';
        const [students, performances] = await Promise.all([
            db.Student.findAll({
                where: { id: { [db.Sequelize.Op.in]: studentIds } },
                attributes: canSeeParentInfo
                    ? ['id', 'fullName', 'school', 'parentPhoneNumber', 'parentEmail']
                    : ['id', 'fullName', 'school']
            }),
            db.StudentPerformance.findAll({
                include: [
                    {
                        model: db.Lesson,
                        where: { id: lessonId },
                        attributes: [],
                        through: { attributes: [] }
                    },
                    {
                        model: db.Student,
                        where: { id: { [db.Sequelize.Op.in]: studentIds } },
                        attributes: ['id'],
                        through: { attributes: [] }
                    }
                ],
                // Nếu (hiếm) có 2 bản ghi cho cùng học sinh: lấy bản mới nhất, cùng quy tắc với mail kết quả
                order: [['id', 'DESC']]
            })
        ]);

        const performanceMap = {};
        performances.forEach(perf => {
            if (perf.Students && perf.Students.length > 0) {
                const studentId = perf.Students[0].id;
                if (!performanceMap[studentId]) {
                    performanceMap[studentId] = perf.toJSON();
                }
            }
        });

        const studentsWithPerformance = students.map(student => {
            const perf = performanceMap[student.id] || null;
            const ls = lessonStudentMap[student.id] || null;
            return {
                id: student.id,
                fullName: student.fullName,
                school: student.school,
                ...(canSeeParentInfo && {
                    parentPhoneNumber: student.parentPhoneNumber,
                    parentEmail: student.parentEmail
                }),
                attendance: ls ? ls.attendance : false,
                gradedFile: ls && ls.gradedFileUrl ? {
                    url: ls.gradedFileUrl,
                    name: ls.gradedFileName
                } : null,
                performance: perf ? {
                    doneTask: perf.doneTask,
                    totalScore: perf.totalScore,
                    incorrectTasks: perf.incorrectTasks,
                    missingTasks: perf.missingTasks,
                    presentation: perf.presentation,
                    skills: perf.skills,
                    comment: perf.comment
                } : null
            };
        });

        return res.status(200).json(studentsWithPerformance);
    } catch (e) {
        console.error(e);
        return res.status(500).json({ message: 'Error fetching students performance' });
    }
};

const postSaveStudentPerformance = async (req, res) => {
    const { performance } = req.body || {};
    // lessonId lấy từ URL (đã được ensureAssignedClass xác thực thuộc lớp của trợ giảng),
    // không tin lessonId trong body để tránh ghi điểm sang buổi của lớp khác.
    const lessonId = parseInt(req.params.lessonId, 10);
    const studentId = parseInt(req.body?.studentId, 10);
    const bodyLessonId = req.body?.lessonId;

    // Validate input trước, rồi mới query DB
    if (!Number.isInteger(studentId) || !Number.isInteger(lessonId) || !performance || typeof performance !== 'object') {
        return res.status(400).json({ message: 'Student ID, Lesson ID và dữ liệu performance là bắt buộc.' });
    }
    if (bodyLessonId !== undefined && parseInt(bodyLessonId, 10) !== lessonId) {
        return res.status(400).json({ message: 'Lesson ID trong dữ liệu không khớp với đường dẫn.' });
    }

    const { doneTask, totalScore, incorrectTasks, missingTasks, presentation, skills, comment } = performance;

    const formattedIncorrectTasks = Array.isArray(incorrectTasks) ? incorrectTasks.join("; ") : incorrectTasks;
    const formattedMissingTasks = Array.isArray(missingTasks) ? missingTasks.join("; ") : missingTasks;

    let t;
    try {
        const [checkLesson, lessonStudent] = await Promise.all([
            db.Lesson.findByPk(lessonId, { attributes: ['id', 'isLocked', 'totalTaskLength'] }),
            db.LessonStudent.findOne({ where: { lessonId, studentId }, attributes: ['lessonId'] })
        ]);
        if (!checkLesson) {
            return res.status(404).json({ message: 'Buổi học không tồn tại.' });
        }
        if (checkLesson.isLocked) {
            return res.status(403).json({ message: 'Buổi học đã bị chốt kết quả, không thể chỉnh sửa điểm số!' });
        }
        if (!lessonStudent) {
            return res.status(404).json({ message: 'Học sinh không có trong danh sách buổi học.' });
        }
        const invalid = validatePerformanceNumbers({ doneTask, totalScore }, checkLesson.totalTaskLength);
        if (invalid) {
            return res.status(400).json({ message: invalid });
        }

        t = await db.sequelize.transaction();
        // Xếp hàng các request lưu cùng (buổi, học sinh) để không tạo 2 bản ghi kết quả
        await lockLessonStudent(db.sequelize, lessonId, studentId, t);

        const existingPerformance = await db.StudentPerformance.findOne({
            include: [
                {
                    model: db.Student,
                    where: { id: studentId },
                    through: { attributes: [] }
                },
                {
                    model: db.Lesson,
                    where: { id: lessonId },
                    through: { attributes: [] }
                }
            ],
            transaction: t
        });

        let performanceRecord;
        if (existingPerformance) {
            // Nếu đã tồn tại, cập nhật dữ liệu performance.
            performanceRecord = await existingPerformance.update({
                doneTask,
                totalScore,
                incorrectTasks: formattedIncorrectTasks,
                missingTasks: formattedMissingTasks,
                presentation,
                skills,
                comment
            }, { transaction: t });
        } else {
            // Nếu chưa tồn tại, tạo mới bản ghi StudentPerformance
            performanceRecord = await db.StudentPerformance.create({
                doneTask,
                totalScore,
                incorrectTasks: formattedIncorrectTasks,
                missingTasks: formattedMissingTasks,
                presentation,
                skills,
                comment
            }, { transaction: t });

            await db.StudentPerformanceLesson.create({
                studentPerformanceId: performanceRecord.id,
                lessonId
            }, { transaction: t });

            await db.StudentPerformanceStudent.create({
                studentPerformanceId: performanceRecord.id,
                studentId
            }, { transaction: t });
        }

        await t.commit();
        return res.status(200).json({ message: 'Lưu kết quả học tập thành công!', studentPerformance: performanceRecord });
    } catch (error) {
        if (t && !t.finished) await t.rollback();
        console.error(error);
        return res.status(500).json({ message: error.message || 'Lỗi khi lưu kết quả học tập.' });
    }
};

// Tìm bản ghi học sinh trong buổi học (đúng lớp) để gắn file bài đã chấm.
// Trả về { error: { status, message } } nếu không hợp lệ.
const findGradableLessonStudent = async (params) => {
    const classId = parseInt(params.classId, 10);
    const lessonId = parseInt(params.lessonId, 10);
    const studentId = parseInt(params.studentId, 10);
    if (!Number.isInteger(classId) || !Number.isInteger(lessonId) || !Number.isInteger(studentId)) {
        return { error: { status: 400, message: 'classId, lessonId và studentId không hợp lệ.' } };
    }

    const [link, lesson, lessonStudent] = await Promise.all([
        db.LessonClass.findOne({ where: { lessonId, classId } }),
        db.Lesson.findByPk(lessonId, { attributes: ['id', 'isLocked'] }),
        db.LessonStudent.findOne({ where: { lessonId, studentId } })
    ]);

    if (!link || !lesson) {
        return { error: { status: 404, message: 'Không tìm thấy buổi học trong lớp này.' } };
    }
    if (lesson.isLocked) {
        return { error: { status: 403, message: 'Buổi học đã bị chốt kết quả, không thể thay đổi file bài chấm!' } };
    }
    if (!lessonStudent) {
        return { error: { status: 404, message: 'Học sinh không có trong danh sách buổi học.' } };
    }
    return { lessonId, studentId, lessonStudent };
};

// Ký tham số để trình duyệt upload PDF thẳng lên Cloudinary (không đi qua Vercel, tránh giới hạn 4.5MB)
const getGradedFileUploadSignature = async (req, res) => {
    try {
        const { error, lessonId, studentId } = await findGradableLessonStudent(req.params);
        if (error) return res.status(error.status).json({ message: error.message });

        return res.status(200).json(createGradedUploadSignature({ lessonId, studentId }));
    } catch (error) {
        console.error('getGradedFileUploadSignature error:', error);
        return res.status(500).json({ message: error.message || 'Lỗi khi tạo chữ ký upload.' });
    }
};

// Trợ giảng upload file PDF bài tập đã chấm của 1 học sinh (thay file cũ nếu có).
// 2 cách: multipart `file` (file nhỏ, qua backend) hoặc JSON { publicId, version, signature, fileName }
// sau khi trình duyệt đã upload thẳng lên Cloudinary bằng chữ ký từ getGradedFileUploadSignature.
const uploadGradedFile = async (req, res) => {
    try {
        const direct = !req.file && req.body && req.body.publicId;
        if (!req.file && !direct) {
            return res.status(400).json({ message: 'Vui lòng chọn file PDF bài đã chấm.' });
        }

        const { error, lessonId, studentId, lessonStudent } = await findGradableLessonStudent(req.params);
        if (error) return res.status(error.status).json({ message: error.message });

        let fileUrl, filePublicId, fileName;
        if (direct) {
            const { publicId, version, signature } = req.body;
            fileUrl = verifyDirectGradedUpload({ publicId, version, signature, lessonId, studentId });
            if (!fileUrl) {
                return res.status(400).json({ message: 'Thông tin file upload không hợp lệ.' });
            }
            filePublicId = publicId;
            fileName = String(req.body.fileName || 'bai-cham.pdf').slice(0, 255);
        } else {
            const result = await uploadGradedPdf(req.file.buffer, { lessonId, studentId });
            fileUrl = result.secure_url;
            filePublicId = result.public_id;
            fileName = fixVietnameseFileName(req.file.originalname);
        }
        const oldPublicId = lessonStudent.gradedFilePublicId;

        await lessonStudent.update({
            gradedFileUrl: fileUrl,
            gradedFilePublicId: filePublicId,
            gradedFileName: fileName
        });

        // Lưu DB xong mới xoá file cũ, tránh mất file khi lưu DB lỗi
        if (oldPublicId && oldPublicId !== filePublicId) {
            await destroyGradedFile(oldPublicId);
        }

        return res.status(200).json({
            message: 'Đã upload file bài chấm.',
            gradedFile: { url: lessonStudent.gradedFileUrl, name: lessonStudent.gradedFileName }
        });
    } catch (error) {
        console.error('uploadGradedFile error:', error);
        return res.status(500).json({ message: error.message || 'Lỗi khi upload file bài chấm.' });
    }
};

const deleteGradedFile = async (req, res) => {
    try {
        const { error, lessonStudent } = await findGradableLessonStudent(req.params);
        if (error) return res.status(error.status).json({ message: error.message });

        const oldPublicId = lessonStudent.gradedFilePublicId;
        await lessonStudent.update({
            gradedFileUrl: null,
            gradedFilePublicId: null,
            gradedFileName: null
        });
        await destroyGradedFile(oldPublicId);

        return res.status(200).json({ message: 'Đã xoá file bài chấm.' });
    } catch (error) {
        console.error('deleteGradedFile error:', error);
        return res.status(500).json({ message: error.message || 'Lỗi khi xoá file bài chấm.' });
    }
};

const getLessonHomeworkList = async (req, res) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);
        const lesson = await db.Lesson.findByPk(lessonId, {
            attributes: ['id', 'homeworkList']
        });
        if (!lesson) {
            return res.status(404).json({ message: 'Lesson not found' });
        }
        return res.status(200).json({ homeworkList: lesson.homeworkList });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ message: 'Error fetching homework list for the lesson' });
    }
};

const updateLessonHomeworkList = async (req, res) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);

        const lesson = await db.Lesson.findByPk(lessonId);
        if (lesson && lesson.isLocked) {
            return res.status(403).json({ message: 'Buổi học đã bị chốt, không thể thay đổi danh sách bài tập!' });
        }

        const { homeworkList } = req.body;
        if (typeof homeworkList !== "string") {
            return res.status(400).json({ message: 'Homework list must be provided as a string.' });
        }

        if (!lesson) {
            return res.status(404).json({ message: 'Lesson not found' });
        }
        // Nếu lesson đã có danh sách bài tập thì cập nhật (thay thế hoàn toàn)
        lesson.homeworkList = homeworkList;
        await lesson.save();

        return res.status(200).json({
            message: 'Homework list updated successfully',
            homeworkList: lesson.homeworkList
        });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ message: 'Error updating homework list for the lesson' });
    }
};

const updateLessonContent = async (req, res) => {
    try {
        const classId = parseInt(req.params.classId, 10);
        const lessonId = parseInt(req.params.lessonId, 10);

        const lesson = await db.Lesson.findByPk(lessonId);
        if (lesson && lesson.isLocked) {
            return res.status(403).json({ message: 'Buổi học đã bị chốt, không thể thay đổi nội dung buổi học!' });
        }

        // Có thể gửi lessonContent, nextHomework ("BTVN tuần sau", văn bản tự do) hoặc cả hai
        const { lessonContent, nextHomework } = req.body;

        if (lessonContent === undefined && nextHomework === undefined) {
            return res.status(400).json({ message: 'Thiếu dữ liệu cần cập nhật.' });
        }
        if (lessonContent !== undefined && (typeof lessonContent !== 'string' || lessonContent.trim() === '')) {
            return res.status(400).json({ message: 'Nội dung buổi học không được để trống.' });
        }
        if (nextHomework !== undefined && typeof nextHomework !== 'string') {
            return res.status(400).json({ message: 'BTVN tuần sau phải là văn bản.' });
        }

        // Kiểm tra buổi học có tồn tại
        if (!lesson) {
            return res.status(404).json({ message: 'Buổi học không tồn tại.' });
        }

        // (Tùy chọn) Kiểm tra buổi học có thuộc lớp đó không
        const isInClass = await db.LessonClass.findOne({
            where: { lessonId, classId }
        });
        if (!isInClass) {
            return res.status(400).json({ message: 'Buổi học này không thuộc lớp hiện tại.' });
        }

        // Cập nhật nội dung và lưu
        if (lessonContent !== undefined) lesson.lessonContent = lessonContent;
        if (nextHomework !== undefined) lesson.nextHomework = nextHomework.trim();
        await lesson.save();

        return res.status(200).json({
            message: 'Cập nhật nội dung buổi học thành công!',
            lesson: {
                id: lesson.id,
                lessonContent: lesson.lessonContent,
                nextHomework: lesson.nextHomework || '',
                lessonDate: lesson.lessonDate,
                totalTaskLength: lesson.totalTaskLength
            }
        });
    } catch (error) {
        console.error('updateLessonContent error:', error);
        return res.status(500).json({ message: 'Lỗi khi cập nhật nội dung buổi học.' });
    }
};

const getLessonInfo = async (req, res) => {
    try {
        // Route: /assistant/classes/:id/lessons/:lessonId
        const classId = parseInt(req.params.classId ?? req.params.id, 10);
        const lessonId = parseInt(req.params.lessonId, 10);

        // (Tùy chọn) Kiểm tra buổi học có thực sự thuộc lớp không
        const mapping = await db.LessonClass.findOne({
            where: { classId, lessonId }
        });
        if (!mapping) {
            return res.status(404).json({ message: 'Buổi học không thuộc lớp này.' });
        }

        // Lấy thông tin buổi học
        const lesson = await db.Lesson.findByPk(lessonId, {
            attributes: ['id', 'lessonDate', 'lessonContent', 'nextHomework', 'totalTaskLength', 'homeworkList', 'isLocked']
        });

        if (!lesson) {
            return res.status(404).json({ message: 'Không tìm thấy buổi học.' });
        }

        return res.status(200).json(lesson);
    } catch (error) {
        console.error('getLessonInfo error:', error);
        return res.status(500).json({ message: 'Lỗi khi lấy thông tin buổi học.' });
    }
};

const updateStudentAttendance = async (req, res) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);
        const studentId = parseInt(req.params.studentId, 10);

        const lesson = await db.Lesson.findByPk(lessonId);
        if (lesson && lesson.isLocked) {
            return res.status(403).json({ message: 'Buổi học đã bị chốt, không thể thay đổi trạng thái điểm danh!' });
        }

        const { attendance } = req.body || {}; // Giá trị boolean gửi từ frontend
        if (typeof attendance !== 'boolean' || !Number.isInteger(studentId)) {
            return res.status(400).json({ message: 'Dữ liệu điểm danh không hợp lệ.' });
        }

        // Chỉ cập nhật học sinh đã có trong snapshot của buổi học; KHÔNG upsert
        // (upsert sẽ thêm học sinh lạ vào buổi → hiện trong bảng điểm và bị gửi mail kết quả).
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
        return res.status(500).json({ message: 'Lỗi khi cập nhật điểm danh' });
    }
};

const updateHomeworkList = async (req, res) => {
    try {
        const { id } = req.params;

        const lesson = await db.Lesson.findByPk(id);
        if (lesson && lesson.isLocked) {
            return res.status(403).json({ message: 'Buổi học đã bị chốt, không thể thay đổi danh sách bài tập!' });
        }

        const { homeworkList } = req.body;
        const tasks = homeworkList ? homeworkList.split(',').filter(item => item.trim() !== '') : [];
        const calculatedLength = tasks.length;

        // Cập nhật vào Database
        await db.Lesson.update(
            {
                homeworkList: homeworkList,
                totalTaskLength: calculatedLength // Tự động cập nhật số lượng
            },
            { where: { id } }
        );

        return res.status(200).json({
            message: 'Cập nhật thành công',
            totalTaskLength: calculatedLength
        });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

const generateAiCommentForStudent = async (req, res) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);
        const studentId = parseInt(req.params.studentId, 10);

        const lesson = await db.Lesson.findByPk(lessonId);
        if (!lesson) {
            return res.status(404).json({ message: 'Buổi học không tồn tại' });
        }
        if (lesson.isLocked) {
            return res.status(403).json({ message: 'Buổi học đã bị chốt, không thể chỉnh sửa nhận xét.' });
        }

        const student = await db.Student.findByPk(studentId, { attributes: ['id', 'fullName'] });
        if (!student) {
            return res.status(404).json({ message: 'Học sinh không tồn tại' });
        }

        const performance = await db.StudentPerformance.findOne({
            include: [
                { model: db.Student, where: { id: studentId }, through: { attributes: [] } },
                { model: db.Lesson, where: { id: lessonId }, through: { attributes: [] } }
            ]
        });
        if (!performance) {
            return res.status(404).json({ message: 'Học sinh này chưa có dữ liệu chấm bài cho buổi học, hãy ấn Submit trước.' });
        }

        const lessonStudent = await db.LessonStudent.findOne({ where: { lessonId, studentId } });
        if (!lessonStudent) {
            return res.status(404).json({ message: 'Học sinh không có trong danh sách buổi học.' });
        }

        const comment = await aiService.generateComment({
            totalTaskLength: lesson.totalTaskLength,
            doneTask: performance.doneTask,
            totalScore: performance.totalScore,
            incorrectTasks: performance.incorrectTasks,
            missingTasks: performance.missingTasks,
            presentation: performance.presentation,
            skills: performance.skills,
            attendance: lessonStudent ? lessonStudent.attendance : false
        });

        await performance.update({ comment });

        return res.status(200).json({
            message: 'Đã tạo nhận xét AI thành công',
            studentId,
            comment
        });
    } catch (error) {
        console.error('generateAiCommentForStudent error:', error);
        return res.status(500).json({ message: error.message || 'Lỗi khi tạo nhận xét AI' });
    }
};

const generateAiCommentStateless = async (req, res) => {
    try {
        const {
            totalTaskLength,
            doneTask,
            totalScore,
            incorrectTasks,
            missingTasks,
            presentation,
            skills,
            attendance
        } = req.body || {};

        const comment = await aiService.generateComment({
            totalTaskLength: totalTaskLength || 0,
            doneTask: doneTask || 0,
            totalScore: totalScore || 0,
            incorrectTasks: incorrectTasks || '',
            missingTasks: missingTasks || '',
            presentation: presentation || '',
            skills: skills || '',
            attendance: attendance !== false
        });

        return res.status(200).json({ comment });
    } catch (error) {
        console.error('generateAiCommentStateless error:', error);
        return res.status(500).json({ message: error.message || 'Lỗi khi tạo nhận xét AI' });
    }
};

const generateAiCommentForLesson = async (req, res) => {
    try {
        const lessonId = parseInt(req.params.lessonId, 10);

        const lesson = await db.Lesson.findByPk(lessonId);
        if (!lesson) {
            return res.status(404).json({ message: 'Buổi học không tồn tại' });
        }
        if (lesson.isLocked) {
            return res.status(403).json({ message: 'Buổi học đã bị chốt, không thể chỉnh sửa nhận xét.' });
        }

        const performances = await db.StudentPerformance.findAll({
            include: [
                { model: db.Lesson, where: { id: lessonId }, through: { attributes: [] } },
                { model: db.Student, attributes: ['id', 'fullName'], through: { attributes: [] } }
            ]
        });

        const isGraded = (p) => {
            const hasIncorrect = Array.isArray(p.incorrectTasks)
                ? p.incorrectTasks.length > 0
                : (p.incorrectTasks && String(p.incorrectTasks).trim() !== '');
            const hasMissing = Array.isArray(p.missingTasks)
                ? p.missingTasks.length > 0
                : (p.missingTasks && String(p.missingTasks).trim() !== '');
            return p.doneTask > 0 || p.totalScore > 0 || hasIncorrect || hasMissing;
        };
        const validPerformances = performances.filter(isGraded);

        if (validPerformances.length === 0) {
            return res.status(400).json({ message: 'Chưa có học sinh nào được chấm bài cho buổi học này.' });
        }

        const lessonStudents = await db.LessonStudent.findAll({ where: { lessonId } });
        const attendanceMap = {};
        lessonStudents.forEach(ls => { attendanceMap[ls.studentId] = ls.attendance; });

        const results = await Promise.allSettled(
            validPerformances.map(async (perf) => {
                const student = perf.Students && perf.Students[0];
                if (!student) throw new Error('Không có student gắn với performance');
                const comment = await aiService.generateComment({
                    totalTaskLength: lesson.totalTaskLength,
                    doneTask: perf.doneTask,
                    totalScore: perf.totalScore,
                    incorrectTasks: perf.incorrectTasks,
                    missingTasks: perf.missingTasks,
                    presentation: perf.presentation,
                    skills: perf.skills,
                    attendance: attendanceMap[student.id] || false
                });
                await perf.update({ comment });
                return { studentId: student.id, fullName: student.fullName, comment };
            })
        );

        const succeeded = results
            .filter(r => r.status === 'fulfilled')
            .map(r => r.value);
        const failed = results
            .filter(r => r.status === 'rejected')
            .map(r => (r.reason && r.reason.message) || 'unknown error');

        return res.status(200).json({
            message: `Đã tạo ${succeeded.length}/${validPerformances.length} nhận xét`,
            results: succeeded,
            failed
        });
    } catch (error) {
        console.error('generateAiCommentForLesson error:', error);
        return res.status(500).json({ message: error.message || 'Lỗi khi tạo nhận xét AI cho cả lớp' });
    }
};

module.exports = {
    ensureAssignedClass,
    ensureAssignedLesson,
    requireActiveAssistant,
    getAssistantInfo: getAssistantInfo,
    createAssistant: createAssistant,
    requestVerificationCode: requestVerificationCode,
    verifyAssistantCode: verifyAssistantCode,
    postClassAssistantCRUD: postClassAssistantCRUD,
    postAssistantDeleteCRUD: postAssistantDeleteCRUD,
    postDeleteClassAssistantCRUD: postDeleteClassAssistantCRUD,
    updateAssistant: updateAssistant,
    getAssistantClasses: getAssistantClasses,
    getClassStudentDetail: getClassStudentDetail,
    getAssistantLessons: getAssistantLessons,
    getLessonStudentsPerformance: getLessonStudentsPerformance,
    postSaveStudentPerformance: postSaveStudentPerformance,
    getGradedFileUploadSignature: getGradedFileUploadSignature,
    uploadGradedFile: uploadGradedFile,
    deleteGradedFile: deleteGradedFile,
    getLessonHomeworkList: getLessonHomeworkList,
    updateLessonHomeworkList: updateLessonHomeworkList,
    updateLessonContent: updateLessonContent,
    getLessonInfo: getLessonInfo,
    updateStudentAttendance: updateStudentAttendance,
    updateHomeworkList: updateHomeworkList,
    generateAiCommentForStudent: generateAiCommentForStudent,
    generateAiCommentForLesson: generateAiCommentForLesson,
    generateAiCommentStateless: generateAiCommentStateless
}
