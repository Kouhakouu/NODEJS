'use strict';
// Một quản lý có thể phụ trách nhiều khối (ví dụ cùng lúc khối 6, 7, 8, 9).
// Mỗi dòng ở đây = 1 khối mà quản lý đó được phép xem/thao tác.
const { Model } = require('sequelize');
module.exports = (sequelize, DataTypes) => {
    class Manager_Grade extends Model {
        static associate(models) {
            Manager_Grade.belongsTo(models.Manager, { foreignKey: 'managerId', as: 'manager' });
        }
    }
    Manager_Grade.init({
        managerId: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            allowNull: false,
            references: { model: 'Managers', key: 'userId' },
            onUpdate: 'CASCADE',
            onDelete: 'CASCADE'
        },
        // Trùng giá trị với Classes.gradeLevel (ví dụ: "6", "7", "8", "9")
        gradeLevel: {
            type: DataTypes.STRING,
            primaryKey: true,
            allowNull: false
        }
    }, {
        sequelize,
        modelName: 'Manager_Grade',
        tableName: 'Manager_Grades',
        timestamps: false
    });
    return Manager_Grade;
};
