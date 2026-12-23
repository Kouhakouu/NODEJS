'use strict';
// Bảng ZaloSendLogs: mỗi dòng = tin Zalo kết quả của 1 học sinh trong 1 buổi học, dùng để không gửi trùng (mỗi tin mất phí).
// Chỉ ghi khi gửi thật (ZALO_ZNS_MODE=production).
//   status: sending = đang gửi | sent = đã gửi | failed = Zalo từ chối, gửi lại được
//           unknown = mất kết nối giữa chừng, không rõ Zalo đã nhận chưa
//   sentAt / sendCount: lần gửi thành công gần nhất và tổng số lần gửi thành công
// Không đặt khoá ngoại để việc xoá buổi học / học sinh không bị ảnh hưởng và vẫn còn dữ liệu đối soát phí.
// DB KHÔNG quản lý bằng sequelize-cli db:migrate → bảng được tạo bởi scripts/addZaloOaTokens.js.

const CREATE_SQL = `
    CREATE TABLE IF NOT EXISTS "ZaloSendLogs" (
        "id" SERIAL PRIMARY KEY,
        "lessonId" INTEGER NOT NULL,
        "studentId" INTEGER NOT NULL,
        "status" VARCHAR(20) NOT NULL,
        "kind" VARCHAR(30),
        "phone" VARCHAR(20),
        "msgId" VARCHAR(100),
        "error" TEXT,
        "sentBy" INTEGER,
        "sentAt" TIMESTAMP WITH TIME ZONE,
        "sendCount" INTEGER NOT NULL DEFAULT 0,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        UNIQUE ("lessonId", "studentId")
    )
`;

module.exports = {
    CREATE_SQL,
    up: async (queryInterface) => {
        await queryInterface.sequelize.query(CREATE_SQL);
    },
    down: async (queryInterface) => {
        await queryInterface.sequelize.query(`DROP TABLE IF EXISTS "ZaloSendLogs"`);
    }
};
