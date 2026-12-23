// Nơi DUY NHẤT thêm / xoá học sinh khỏi lớp. Mỗi thao tác cập nhật đồng bộ 3 chỗ:
//   1. Student_Classes        danh sách lớp hiện tại
//   2. Student_Class_History  lịch sử lớp (ngày vào, ngày rời)
//   3. Lesson_Students        danh sách các buổi CHƯA CHỐT từ ngày hiệu lực trở đi
// Buổi trước ngày hiệu lực không bao giờ bị đụng tới: em mới vào không bị tính "chưa nộp" ở buổi
// chưa học, em rời lớp không mất điểm danh và bài chấm ở buổi đã học.
//
// Mọi hàm phải chạy trong transaction của nơi gọi.
const db = require('../models');
const { toVNYmd } = require('../utils/emailHelpers');

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

const ymdVN = (dateLike) => {
    const [y, m, d] = toVNYmd(dateLike);
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};
const todayVN = () => ymdVN(new Date());
const displayDate = (ymd) => ymd.split('-').reverse().join('/');

// 'YYYY-MM-DD' từ client; bỏ trống = hôm nay (giờ VN). Không nhận ngày tương lai vì
// Student_Classes đổi ngay lập tức, lịch sử sẽ lệch với danh sách lớp.
const resolveEffectiveDate = (input) => {
    const today = todayVN();
    if (input === undefined || input === null || input === '') return today;
    const value = String(input);
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
    if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
        throw badRequest('Ngày hiệu lực không hợp lệ.');
    }
    if (value > today) throw badRequest('Ngày hiệu lực không được ở tương lai.');
    return value;
};

const uniqueIds = (ids) => [...new Set((ids || []).map(Number))].filter(id => Number.isInteger(id) && id > 0);

// Khoá hồ sơ học sinh để 2 request cùng lúc không thêm trùng (Student_Classes không có unique index)
const lockStudents = (studentIds, transaction) => db.sequelize.query(
    'SELECT id FROM "Students" WHERE id IN (:studentIds) ORDER BY id FOR UPDATE',
    { replacements: { studentIds }, transaction }
);

const findOpenLessonIds = async (classId, fromDate, transaction) => {
    const [rows] = await db.sequelize.query(`
        SELECT l.id
        FROM "Lessons" l
        JOIN "Lesson_Classes" lc ON lc."lessonId" = l.id
        WHERE lc."classId" = :classId
          AND l."isLocked" IS NOT TRUE
          AND (l."lessonDate" AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= :fromDate
    `, { replacements: { classId, fromDate }, transaction });
    return rows.map(r => r.id);
};

// Trả về id các học sinh thực sự được thêm (bỏ qua em đang trong lớp)
const addStudentsToClass = async ({ classId, studentIds, effectiveDate, userId = null, transaction }) => {
    const ids = uniqueIds(studentIds);
    if (ids.length === 0) return [];
    const date = resolveEffectiveDate(effectiveDate);
    await lockStudents(ids, transaction);

    const existing = await db.Student_Classes.findAll({
        where: { classId, studentId: ids }, attributes: ['studentId'], transaction
    });
    const existingIds = new Set(existing.map(r => r.studentId));
    const newIds = ids.filter(id => !existingIds.has(id));
    if (newIds.length === 0) return [];

    const classroom = await db.Class.findByPk(classId, { attributes: ['className'], transaction });
    await db.Student_Classes.bulkCreate(newIds.map(studentId => ({ classId, studentId })), { transaction });

    // Rời rồi vào lại không cách ngày (vd xoá nhầm, thêm lại ngay) thì nối tiếp khoảng cũ.
    // Thêm lại với ngày vào sớm hơn thì lấy ngày mới: đây là cách sửa ngày vào lớp bị sai.
    const [resumed] = await db.sequelize.query(`
        UPDATE "Student_Class_History" h
        SET "startDate" = LEAST(h."startDate", CAST(:date AS DATE)),
            "startEstimated" = h."startEstimated" AND h."startDate" <= CAST(:date AS DATE),
            "endDate" = NULL, "endEstimated" = FALSE, "endedBy" = NULL, "endReason" = NULL, "updatedAt" = NOW()
        WHERE h.id IN (
            SELECT DISTINCT ON ("studentId") id
            FROM "Student_Class_History"
            WHERE "classId" = :classId AND "studentId" IN (:newIds) AND "endDate" >= :date
            ORDER BY "studentId", "endDate" DESC, id DESC
        )
        RETURNING h."studentId"
    `, { replacements: { classId, newIds, date }, transaction });
    const resumedIds = new Set(resumed.map(r => r.studentId));
    await db.StudentClassHistory.bulkCreate(
        newIds.filter(id => !resumedIds.has(id)).map(studentId => ({
            studentId, classId, className: classroom.className, startDate: date, startedBy: userId
        })),
        { transaction }
    );

    const lessonIds = await findOpenLessonIds(classId, date, transaction);
    if (lessonIds.length > 0) {
        await db.LessonStudent.bulkCreate(
            lessonIds.flatMap(lessonId => newIds.map(studentId => ({ lessonId, studentId, attendance: true }))),
            { ignoreDuplicates: true, transaction }
        );
    }
    return newIds;
};

// Trả về id các học sinh thực sự bị xoá khỏi lớp. reasons: Map studentId -> lý do (tuỳ chọn)
const removeStudentsFromClass = async ({
    classId, studentIds, effectiveDate, userId = null, reasons = new Map(), transaction
}) => {
    const ids = uniqueIds(studentIds);
    if (ids.length === 0) return [];
    const date = resolveEffectiveDate(effectiveDate);
    await lockStudents(ids, transaction);

    const links = await db.Student_Classes.findAll({
        where: { classId, studentId: ids }, attributes: ['studentId'], transaction
    });
    const removedIds = uniqueIds(links.map(l => l.studentId));
    if (removedIds.length === 0) return [];
    await db.Student_Classes.destroy({ where: { classId, studentId: removedIds }, transaction });

    const open = await db.StudentClassHistory.findAll({
        where: { classId, studentId: removedIds, endDate: null }, transaction
    });
    for (const row of open) {
        await row.update({
            // Ngày rời chọn sớm hơn ngày vào thì coi như rời ngay ngày vào
            endDate: date < row.startDate ? row.startDate : date,
            endedBy: userId,
            endReason: reasons.get(row.studentId) || null
        }, { transaction });
    }

    // Buổi đã có kết quả hoặc file bài chấm nghĩa là em có học: giữ nguyên dù sau ngày rời lớp
    const lessonIds = await findOpenLessonIds(classId, date, transaction);
    if (lessonIds.length > 0) {
        await db.sequelize.query(`
            DELETE FROM "Lesson_Students" ls
            WHERE ls."lessonId" IN (:lessonIds) AND ls."studentId" IN (:removedIds)
              AND ls."gradedFileUrl" IS NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM "StudentPerformance_Lessons" spl
                  JOIN "StudentPerformance_Students" sps ON sps."studentPerformanceId" = spl."studentPerformanceId"
                  WHERE spl."lessonId" = ls."lessonId" AND sps."studentId" = ls."studentId"
              )
        `, { replacements: { lessonIds, removedIds }, transaction });
    }
    return removedIds;
};

// Đặt danh sách lớp của 1 học sinh: chỉ thêm / xoá phần chênh lệch, lớp giữ nguyên thì không đụng tới
const setStudentClasses = async ({ studentId, classIds, effectiveDate, userId = null, transaction }) => {
    const target = uniqueIds(classIds);
    const links = await db.Student_Classes.findAll({
        where: { studentId }, attributes: ['classId'], transaction
    });
    const current = uniqueIds(links.map(l => l.classId));
    const common = { studentIds: [studentId], effectiveDate, userId, transaction };
    for (const classId of current.filter(id => !target.includes(id))) {
        await removeStudentsFromClass({ ...common, classId });
    }
    for (const classId of target.filter(id => !current.includes(id))) {
        await addStudentsToClass({ ...common, classId });
    }
};

// Chuyển 1 học sinh từ lớp cũ sang lớp mới kể từ ngày hiệu lực: rời lớp cũ và vào lớp mới cùng ngày.
// Buổi ở lớp cũ trước ngày này và buổi đã có kết quả được giữ như removeStudentsFromClass.
const transferStudent = async ({ studentId, fromClass, toClass, effectiveDate, userId = null, transaction }) => {
    const date = resolveEffectiveDate(effectiveDate);
    await lockStudents([studentId], transaction);

    const open = await db.StudentClassHistory.findOne({
        where: { classId: fromClass.id, studentId, endDate: null }, transaction
    });
    if (open && date < open.startDate) {
        throw badRequest(`Ngày chuyển không được trước ngày vào lớp ${fromClass.className} (${displayDate(open.startDate)}).`);
    }

    const common = { studentIds: [studentId], effectiveDate: date, userId, transaction };
    const removed = await removeStudentsFromClass({
        ...common,
        classId: fromClass.id,
        reasons: new Map([[studentId, `Chuyển sang lớp ${toClass.className}`]])
    });
    if (removed.length === 0) {
        throw Object.assign(new Error(`Học sinh không còn trong lớp ${fromClass.className}.`), { statusCode: 404 });
    }
    const added = await addStudentsToClass({ ...common, classId: toClass.id });
    if (added.length === 0) {
        throw Object.assign(
            new Error(`Học sinh đang học ở lớp ${toClass.className} rồi. Nếu em chỉ thôi học lớp ${fromClass.className}, hãy dùng "Xoá khỏi lớp".`),
            { statusCode: 409 }
        );
    }
    return date;
};

// Danh sách học sinh cho một buổi học sắp tạo.
//   - Buổi hôm nay hoặc sắp tới: danh sách lớp hiện tại.
//   - Buổi đã qua: các em thuộc lớp vào đúng ngày đó theo lịch sử lớp, kể cả em nay đã rời lớp.
//     Lớp chưa có lịch sử nào ở ngày đó (vd vừa nhập danh sách rồi tạo bù các buổi trước)
//     thì dùng danh sách hiện tại, nếu không buổi học sẽ trống.
// notice: câu báo cho quản lý khi danh sách khác với lớp hiện tại, null nếu giống nhau.
const getLessonRoster = async ({ classId, lessonDate, transaction }) => {
    const parsed = new Date(lessonDate);
    if (Number.isNaN(parsed.getTime())) throw badRequest('Ngày học không hợp lệ.');
    const date = ymdVN(parsed);

    const [current] = await db.sequelize.query(`
        SELECT s.id, s."fullName", h."startDate"::text AS "startDate", h."startEstimated"
        FROM "Students" s
        LEFT JOIN "Student_Class_History" h
            ON h."studentId" = s.id AND h."classId" = :classId AND h."endDate" IS NULL
        WHERE s.id IN (SELECT "studentId" FROM "Student_Classes" WHERE "classId" = :classId)
        ORDER BY s."fullName", s.id
    `, { replacements: { classId }, transaction });
    const currentIds = current.map(s => s.id);
    if (date >= todayVN()) return { studentIds: currentIds, notice: null };

    const [members] = await db.sequelize.query(`
        SELECT DISTINCT s.id, s."fullName"
        FROM "Student_Class_History" h
        JOIN "Students" s ON s.id = h."studentId"
        WHERE h."classId" = :classId AND h."startDate" <= :date
          AND (h."endDate" IS NULL OR h."endDate" > :date)
        ORDER BY s."fullName", s.id
    `, { replacements: { classId, date }, transaction });
    if (members.length === 0) {
        return {
            studentIds: currentIds,
            notice: currentIds.length === 0 ? null
                : `Lớp chưa có lịch sử ở ngày ${displayDate(date)} nên buổi học dùng danh sách lớp hiện tại (${currentIds.length} học sinh).`
        };
    }

    const memberIds = new Set(members.map(s => s.id));
    // Đang trong lớp mà chưa được ghi lịch sử: không biết ngày vào nên vẫn đưa vào buổi
    current.filter(s => !s.startDate).forEach(s => memberIds.add(s.id));
    const joinedLater = current.filter(s => !memberIds.has(s.id));
    const left = members.filter(s => !currentIds.includes(s.id));
    const parts = [];
    if (joinedLater.length > 0) {
        parts.push(`Không đưa vào buổi vì vào lớp sau ngày này: ${joinedLater
            .map(s => `${s.fullName} (${s.startEstimated ? 'ước tính ' : ''}${displayDate(s.startDate)})`).join(', ')}.`);
    }
    if (left.length > 0) {
        parts.push(`Có trong buổi dù nay đã rời lớp: ${left.map(s => s.fullName).join(', ')}.`);
    }
    return {
        studentIds: [...memberIds],
        notice: parts.length === 0 ? null
            : [`Sĩ số lấy theo lịch sử lớp ngày ${displayDate(date)}: ${memberIds.size} học sinh.`, ...parts].join('\n')
    };
};

// Gọi ngay trước khi xoá lớp: đóng lịch sử để không còn khoảng "đang học" ở lớp không tồn tại
const closeClassHistory = ({ classId, userId = null, transaction }) => db.sequelize.query(`
    UPDATE "Student_Class_History"
    SET "endDate" = GREATEST("startDate", CAST(:today AS DATE)), "endedBy" = :userId,
        "endReason" = 'Lớp bị xoá', "updatedAt" = NOW()
    WHERE "classId" = :classId AND "endDate" IS NULL
`, { replacements: { classId, userId, today: todayVN() }, transaction });

module.exports = {
    resolveEffectiveDate,
    addStudentsToClass,
    removeStudentsFromClass,
    transferStudent,
    setStudentClasses,
    getLessonRoster,
    closeClassHistory
};
