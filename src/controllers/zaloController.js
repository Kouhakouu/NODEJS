const db = require("../models");
const { formatDateVN } = require("../utils/emailHelpers");
const {
    getZnsMode,
    normalizeVNPhone,
    sendZnsMessage,
    describeZaloError,
    buildLessonResultZns,
} = require("../services/zaloService");
const { getLessonSendLogs, claimSend, markSent, markFailed } = require("../services/zaloSendLog");

// POST /manager/classes/:classId/lessons/:lessonId/send-results-zalo?offset=0&limit=10
// Thêm &studentId=... để chỉ gửi riêng cho 1 học sinh (dùng khi gửi lại tin bị lỗi).
// Gửi tin ZNS ngắn tới SĐT phụ huynh của học sinh có mặt: số bài làm được / làm đúng, hoặc "Con chưa nộp bài tập về nhà".
// Gửi thật (production) thì học sinh đã nhận tin của buổi này được bỏ qua (alreadySent), không gửi trùng.
// Muốn gửi lại phải gửi riêng kèm &force=1 (giao diện hỏi xác nhận trước).
// Nội dung chi tiết vẫn nằm trong mail kết quả (send-results-emails).
// Khi ZALO_ZNS_MODE chưa bật (dry-run) thì không gửi gì, chỉ trả về nội dung tin để xem trước.
const sendLessonResultsZalo = async (req, res) => {
    try {
        const classId = parseInt(req.params.classId, 10);
        const lessonId = parseInt(req.params.lessonId, 10);

        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 20);
        const onlyStudentId = req.query.studentId ? parseInt(req.query.studentId, 10) : null;
        // Chỉ cho gửi lại từng học sinh một, không có đường gửi lại cả lớp
        const force = Boolean(onlyStudentId) && req.query.force === "1";

        const [lesson, cls] = await Promise.all([
            db.Lesson.findByPk(lessonId),
            db.Class.findByPk(classId, { attributes: ["id", "className"] }),
        ]);
        if (!lesson) return res.status(404).json({ message: "Lesson not found" });
        if (!cls) return res.status(404).json({ message: "Class not found" });
        if (!lesson.isLocked) {
            return res.status(400).json({ message: "Buổi học chưa chốt, không thể gửi Zalo." });
        }

        const [lessonStudentRows, [perfRows]] = await Promise.all([
            // Chỉ gửi cho học sinh có mặt, giống mail kết quả
            db.LessonStudent.findAll({
                where: { lessonId, attendance: true },
                attributes: ["studentId"],
                order: [["studentId", "ASC"]],
            }),
            db.sequelize.query(
                `
                SELECT sp.id, sp."doneTask", sp."totalScore", sps."studentId"
                FROM "StudentPerformances" sp
                INNER JOIN "StudentPerformance_Lessons" spl ON spl."studentPerformanceId" = sp.id
                INNER JOIN "StudentPerformance_Students" sps ON sps."studentPerformanceId" = sp.id
                WHERE spl."lessonId" = :lessonId
                ORDER BY sp.id DESC
                `,
                { replacements: { lessonId } }
            ),
        ]);

        const lessonStudentIds = lessonStudentRows.map(r => r.studentId);
        const students = lessonStudentIds.length > 0
            ? await db.Student.findAll({
                where: { id: { [db.Sequelize.Op.in]: lessonStudentIds } },
                attributes: ["id", "fullName", "parentEmail", "parentPhoneNumber", "school"],
            })
            : [];
        const studentMap = new Map(students.map(s => [s.id, s]));

        let orderedStudents = lessonStudentIds.map(id => studentMap.get(id)).filter(Boolean);

        if (onlyStudentId) {
            orderedStudents = orderedStudents.filter(s => s.id === onlyStudentId);
            if (orderedStudents.length === 0) {
                return res.status(400).json({
                    message: "Học sinh này vắng hoặc không thuộc buổi học, không thể gửi Zalo.",
                });
            }
        }

        // Mỗi học sinh lấy bản ghi kết quả mới nhất (giống mail kết quả)
        const perfByStudentId = new Map();
        for (const row of perfRows) {
            if (!perfByStudentId.has(row.studentId)) perfByStudentId.set(row.studentId, row);
        }

        const totalStudents = orderedStudents.length;
        const batchStudents = orderedStudents.slice(offset, offset + limit);
        const lessonDate = formatDateVN(lesson.lessonDate);
        const mode = getZnsMode();

        const studentInfo = (s) => ({
            studentId: s.id,
            fullName: s.fullName,
            email: s.parentEmail || null,
            parentPhoneNumber: s.parentPhoneNumber || null,
            school: s.school || null,
        });

        let sent = 0;
        let failed = 0;
        let skippedNoPhone = 0;
        const errors = [];
        const skippedStudents = [];
        const sentStudentIds = [];
        const previews = [];
        const alreadySent = [];
        // Chế độ thử không tới phụ huynh nên không ghi lịch sử
        const isReal = mode === "production";

        // Gửi lần lượt từng tin (không song song) để không vượt giới hạn tốc độ của Zalo
        for (const s of batchStudents) {
            const phone = normalizeVNPhone(s.parentPhoneNumber);
            if (!phone) {
                skippedNoPhone++;
                skippedStudents.push({
                    ...studentInfo(s),
                    reason: s.parentPhoneNumber ? "SĐT phụ huynh không đúng định dạng" : "Chưa có SĐT phụ huynh",
                });
                continue;
            }

            const message = buildLessonResultZns({
                studentName: s.fullName,
                className: cls.className,
                lessonDate,
                perf: perfByStudentId.get(s.id) || null,
                totalTaskLength: lesson.totalTaskLength ?? 0,
            });
            previews.push({ studentId: s.id, phone, kind: message.kind, text: message.previewText });

            const key = { lessonId, studentId: s.id };
            if (isReal) {
                const claim = await claimSend({ ...key, kind: message.kind, phone, userId: req.user?.userId, force });
                if (!claim.claimed && claim.status === "sent") {
                    alreadySent.push({ ...studentInfo(s), sentAt: claim.sentAt });
                    continue;
                }
                if (!claim.claimed) {
                    failed++;
                    errors.push({
                        ...studentInfo(s),
                        uncertain: true,
                        reason: claim.status === "sending"
                            ? "Tin đang được gửi ở một lượt khác, hãy chờ ít phút rồi tải lại trang"
                            : "Lần gửi trước bị mất kết nối, không rõ phụ huynh đã nhận chưa. Hãy hỏi phụ huynh trước khi gửi lại",
                    });
                    continue;
                }
            }

            let result;
            try {
                result = await sendZnsMessage({
                    phone,
                    templateId: message.templateId,
                    templateData: message.templateData,
                    // Zalo yêu cầu tối đa 48 ký tự, không có ký tự đặc biệt
                    trackingId: `lesson${lessonId}student${s.id}`,
                });
            } catch (err) {
                failed++;
                console.error(`sendLessonResultsZalo: lỗi gửi Zalo cho HS ${s.id}:`, err.message);
                errors.push({
                    ...studentInfo(s),
                    reason: describeZaloError(err),
                    error: err.message || "unknown error",
                    uncertain: Boolean(err.uncertain),
                });
                if (isReal) {
                    // Không ghi được thì dòng vẫn là "sending", sau 2 phút thành "unknown": không bị gửi trùng
                    await markFailed({ ...key, error: err.message, uncertain: err.uncertain })
                        .catch(e => console.error("ZaloSendLogs markFailed error:", e.message));
                }
                continue;
            }

            sent++;
            sentStudentIds.push(s.id);
            if (isReal) {
                await markSent({ ...key, msgId: result.msgId })
                    .catch(e => console.error("ZaloSendLogs markSent error:", e.message));
            }
        }

        const nextOffset = offset + limit;
        return res.status(200).json({
            message: mode === "dry-run" ? "Chế độ thử: chưa gửi tin Zalo thật nào." : "Đã xử lý một batch tin Zalo.",
            mode,
            dryRun: mode === "dry-run",
            batch: {
                offset,
                limit,
                processed: batchStudents.length,
                nextOffset,
                hasMore: nextOffset < totalStudents,
            },
            totalStudents,
            stats: { sent, failed, skippedNoPhone, alreadySent: alreadySent.length },
            errors,
            skippedStudents,
            sentStudentIds,
            alreadySent,
            previews,
        });
    } catch (error) {
        console.error("sendLessonResultsZalo error:", error);
        return res.status(500).json({ message: describeZaloError(error), error: error.message });
    }
};

// GET /manager/classes/:classId/lessons/:lessonId/zalo-status
// Trạng thái gửi Zalo thật của buổi học, để tải lại trang vẫn biết ai đã nhận tin
const getLessonZaloStatus = async (req, res) => {
    try {
        const items = await getLessonSendLogs(parseInt(req.params.lessonId, 10));
        return res.status(200).json({ mode: getZnsMode(), items });
    } catch (error) {
        console.error("getLessonZaloStatus error:", error);
        return res.status(500).json({ message: "Không tải được trạng thái gửi Zalo" });
    }
};

module.exports = { sendLessonResultsZalo, getLessonZaloStatus };
