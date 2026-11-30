// models/manager.js
'use strict';
const { Model } = require('sequelize');
module.exports = (sequelize, DataTypes) => {
    class Manager extends Model {
        static associate(models) {
            Manager.belongsTo(models.User, { foreignKey: 'userId', as: 'user' });
            // 1 quản lý có thể phụ trách nhiều khối (bảng Manager_Grades)
            Manager.hasMany(models.Manager_Grade, { foreignKey: 'managerId', as: 'grades' });
        }
    }
    Manager.init(
        {
            userId: {
                type: DataTypes.INTEGER,
                primaryKey: true,
                allowNull: false,
                references: { model: 'Users', key: 'userId' },
                onUpdate: 'CASCADE',
                onDelete: 'CASCADE',
            },
            fullName: { type: DataTypes.STRING, allowNull: false },
            phoneNumber: { type: DataTypes.STRING },          // tuỳ chọn
            // Bản sao dạng chuỗi của Manager_Grades ("6,7,8,9"), giữ để tương thích ngược.
            // Khi ĐỌC khối quản lý luôn dùng utils/managerGrades.getManagerGradeLevels().
            gradeLevel: { type: DataTypes.STRING },          // ví dụ: "Grade 10"
        },
        {
            sequelize,
            modelName: 'Manager',
            tableName: 'Managers',
            timestamps: true,
        }
    );
    return Manager;
};
