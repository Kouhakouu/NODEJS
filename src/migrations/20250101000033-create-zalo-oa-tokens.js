'use strict';
// Bảng ZaloOaTokens: lưu access token / refresh token của Zalo OA để gửi tin ZNS.
// Access token sống ~25 giờ, refresh token dùng 1 lần là hết (mỗi lần làm mới Zalo trả refresh token mới),
// nên phải lưu vào DB (không để trong .env được, nhất là khi chạy serverless trên Vercel).
// Chỉ có 1 dòng id = 1. Trùng nội dung với scripts/addZaloOaTokens.js — dùng IF NOT EXISTS
// nên chạy lại nhiều lần vẫn an toàn.

const CREATE_SQL = `
    CREATE TABLE IF NOT EXISTS "ZaloOaTokens" (
        "id" INTEGER PRIMARY KEY,
        "accessToken" TEXT,
        "refreshToken" TEXT,
        "accessTokenExpiresAt" TIMESTAMP WITH TIME ZONE,
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    )
`;

module.exports = {
    CREATE_SQL,
    up: async (queryInterface) => {
        await queryInterface.sequelize.query(CREATE_SQL);
    },
    down: async (queryInterface) => {
        await queryInterface.sequelize.query(`DROP TABLE IF EXISTS "ZaloOaTokens"`);
    }
};
