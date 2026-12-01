'use strict';
// Bảng EmailTemplates: template mail kết quả buổi học theo công ty (CMATH, GOMATH, EDUHUB...).
// Seed sẵn template CMATH từ views/lesson-result.hbs.
// Trùng nội dung với scripts/addEmailTemplates.js — dùng IF NOT EXISTS / ON CONFLICT
// nên chạy lại nhiều lần vẫn an toàn.
const fs = require('fs');
const path = require('path');

const CREATE_SQL = `
    CREATE TABLE IF NOT EXISTS "EmailTemplates" (
        "id" SERIAL PRIMARY KEY,
        "companyName" VARCHAR(255) NOT NULL UNIQUE,
        "subject" VARCHAR(500) NOT NULL,
        "html" TEXT NOT NULL,
        "logoUrl" VARCHAR(1000),
        "logoPublicId" VARCHAR(255),
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    )
`;

const SEED_SQL = `
    INSERT INTO "EmailTemplates" ("companyName", "subject", "html")
    VALUES (:companyName, :subject, :html)
    ON CONFLICT ("companyName") DO NOTHING
`;

const cmathSeed = () => ({
    companyName: 'CMATH',
    subject: '[CMATH EDUCATION] ĐÁNH GIÁ KẾT QUẢ HỌC TẬP',
    html: fs.readFileSync(path.join(__dirname, '..', 'views', 'lesson-result.hbs'), 'utf8'),
});

module.exports = {
    CREATE_SQL,
    SEED_SQL,
    cmathSeed,
    up: async (queryInterface) => {
        await queryInterface.sequelize.query(CREATE_SQL);
        await queryInterface.sequelize.query(SEED_SQL, { replacements: cmathSeed() });
    },
    down: async (queryInterface) => {
        await queryInterface.sequelize.query(`DROP TABLE IF EXISTS "EmailTemplates"`);
    }
};
