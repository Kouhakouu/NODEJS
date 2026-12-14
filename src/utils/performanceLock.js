// Khoá chống tạo trùng kết quả BTVN (StudentPerformance) cho cùng 1 cặp (buổi học, học sinh).
//
// Kết quả nối với buổi/học sinh qua 2 bảng trung gian (StudentPerformance_Lessons / _Students)
// nên DB không đặt được UNIQUE(lessonId, studentId). Khi 2 request lưu cùng lúc (bấm Lưu 2 lần,
// trợ giảng và quản lý cùng sửa) cả hai đều thấy "chưa có" rồi cùng INSERT → 2 bản ghi.
//
// pg_advisory_xact_lock(lessonId, studentId) xếp hàng các transaction cùng cặp; khoá tự nhả khi
// transaction commit/rollback. Gọi NGAY SAU khi mở transaction, TRƯỚC câu findOne kiểm tra đã có chưa
// (READ COMMITTED: câu findOne chạy sau khi lấy khoá sẽ thấy bản ghi transaction trước vừa commit).
const lockLessonStudent = (sequelize, lessonId, studentId, transaction) =>
    sequelize.query('SELECT pg_advisory_xact_lock(:lessonId, :studentId)', {
        replacements: { lessonId: Number(lessonId), studentId: Number(studentId) },
        transaction
    });

module.exports = { lockLessonStudent };
