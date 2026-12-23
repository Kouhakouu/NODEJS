'use strict';
// Lịch sử lớp của học sinh (xem migration 20250101000034).
// Chỉ ghi qua services/classMembershipService, không ghi trực tiếp ở controller.
const { Model } = require('sequelize');
module.exports = (sequelize, DataTypes) => {
    class StudentClassHistory extends Model {
        static associate(models) {
            StudentClassHistory.belongsTo(models.Student, { foreignKey: 'studentId', as: 'student' });
            StudentClassHistory.belongsTo(models.Class, { foreignKey: 'classId', as: 'class' });
        }
    }
    StudentClassHistory.init({
        studentId: {
            type: DataTypes.INTEGER,
            allowNull: false,
            references: { model: 'Students', key: 'id' },
            onDelete: 'CASCADE'
        },
        // NULL khi lớp đã bị xoá, lúc đó còn className
        classId: {
            type: DataTypes.INTEGER,
            allowNull: true,
            references: { model: 'Classes', key: 'id' },
            onDelete: 'SET NULL'
        },
        className: { type: DataTypes.STRING, allowNull: false },
        startDate: { type: DataTypes.DATEONLY, allowNull: false },
        // Ngày bắt đầu KHÔNG còn thuộc lớp; NULL = đang học
        endDate: { type: DataTypes.DATEONLY, allowNull: true },
        startEstimated: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        endEstimated: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        startedBy: { type: DataTypes.INTEGER, allowNull: true },
        endedBy: { type: DataTypes.INTEGER, allowNull: true },
        endReason: { type: DataTypes.TEXT, allowNull: true }
    }, {
        sequelize,
        modelName: 'StudentClassHistory',
        tableName: 'Student_Class_History',
        timestamps: true,
        indexes: [{
            name: 'uq_student_class_history_open',
            unique: true,
            fields: ['studentId', 'classId'],
            where: { endDate: null }
        }]
    });
    return StudentClassHistory;
};
