'use strict';
// Template mail kết quả buổi học theo từng công ty (CMATH, GOMATH, EDUHUB...).
// Admin tạo/sửa template, quản lý chọn template khi bấm "Gửi email".
// html là mã Handlebars, dùng chung bộ biến với views/lesson-result.hbs.
const { Model } = require('sequelize');
module.exports = (sequelize, DataTypes) => {
    class EmailTemplate extends Model {
        static associate() { }
    }
    EmailTemplate.init({
        companyName: {
            type: DataTypes.STRING,
            allowNull: false,
            unique: true
        },
        // Tiêu đề mail, cũng là Handlebars (có thể dùng {{name}}, {{class}}...)
        subject: {
            type: DataTypes.STRING(500),
            allowNull: false
        },
        html: {
            type: DataTypes.TEXT,
            allowNull: false
        },
        // Logo công ty (ảnh trên Cloudinary). Template dùng <img src="cid:logo"> để nhúng vào mail.
        logoUrl: {
            type: DataTypes.STRING(1000),
            allowNull: true
        },
        logoPublicId: {
            type: DataTypes.STRING,
            allowNull: true
        }
    }, {
        sequelize,
        modelName: 'EmailTemplate',
        tableName: 'EmailTemplates',
        timestamps: true
    });
    return EmailTemplate;
};
