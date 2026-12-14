// controllers/authController.js
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const {
    sequelize,
    User,
    Role,
    Admin,
    Assistant,
    Teacher,
    Manager,
    Student
} = require('../models');
const { parseGradeLevels, formatGradeLevels } = require('../utils/managerGrades');
require('dotenv').config();

// Mỗi user chỉ thuộc 1 role nên chỉ cần query đúng 1 bảng profile
const PROFILE_BY_ROLE = {
    ADMIN: { model: Admin, attributes: ['fullName'] },
    ASSISTANT: { model: Assistant, attributes: ['fullName', 'status'] },
    TEACHER: { model: Teacher, attributes: ['fullName'] },
    // Quản lý có thể phụ trách nhiều khối -> lấy kèm bảng Manager_Grades
    MANAGER: {
        model: Manager,
        attributes: ['fullName', 'gradeLevel'],
        include: [{ association: 'grades', attributes: ['gradeLevel'] }]
    },
    STUDENT: { model: Student, attributes: ['fullName'] }
};

//API đăng nhập
exports.login = async (req, res) => {
    const { email, password } = req.body;

    try {
        // 1. Tìm user kèm role
        const user = await User.findOne({
            where: { email },
            include: [{ model: Role, as: 'role', attributes: ['roleName'] }]
        });

        if (!user) {
            return res.status(401).json({ message: 'Email không tồn tại.' });
        }

        // 2. So sánh mật khẩu song song với việc lấy profile theo role
        const roleName = user.role.roleName;
        const profileDef = PROFILE_BY_ROLE[roleName];
        const [valid, profile] = await Promise.all([
            bcrypt.compare(password, user.password),
            profileDef
                ? profileDef.model.findOne({
                    where: { userId: user.userId },
                    attributes: profileDef.attributes,
                    ...(profileDef.include ? { include: profileDef.include } : {})
                })
                : null
        ]);

        if (!valid) {
            return res.status(401).json({ message: 'Mật khẩu không đúng.' });
        }

        // 3. Lấy fullName và các trường riêng theo role
        const fullName = profile?.fullName ?? null;
        // Mảng khối từ Manager_Grades; quan lý cũ chưa backfill thì đọc tạm cột cũ
        const gradeLevels = roleName === 'MANAGER'
            ? (parseGradeLevels((profile?.grades || []).map(g => g.gradeLevel)).length
                ? parseGradeLevels((profile?.grades || []).map(g => g.gradeLevel))
                : parseGradeLevels(profile?.gradeLevel))
            : [];
        const gradeLevel = gradeLevels.length ? formatGradeLevels(gradeLevels) : null;
        const status = roleName === 'ASSISTANT' ? profile?.status ?? 0 : null;

        // 4. Tạo token
        const token = jwt.sign(
            { userId: user.userId, role: roleName },
            process.env.JWT_SECRET,
            { expiresIn: '2h' }
        );

        // 5. Trả về
        return res.json({
            token,
            user: {
                id: user.userId,
                email: user.email,
                role: roleName,
                fullName,
                ...(gradeLevel && { gradeLevel, gradeLevels }),
                ...(status !== null && { status })
            }
        });

    } catch (err) {
        console.error(
            err.original?.errors?.map(e => e.message) || err.message
        );
        return res.status(500).json({ message: 'Login failed' });
    }
};

// API đăng ký dành cho học sinh — xử lý 2 trường hợp:
// 1. Hồ sơ học sinh đã được admin nhập sẵn (tìm theo fullName + DOB) → tạo User rồi gán userId
// 2. Học sinh hoàn toàn mới → tạo cả User lẫn Student
exports.registerStudent = async (req, res) => {
    const { email, password, fullName, DOB, school, parentPhoneNumber, parentEmail } = req.body || {};

    if (!email || !password || !fullName || !DOB) {
        return res.status(400).json({ message: 'Vui lòng nhập đầy đủ các trường bắt buộc.' });
    }

    // Mở transaction SAU khi validate: mỗi transaction giữ 1 connection (pool chỉ có 2),
    // return sớm mà không rollback sẽ làm rò connection và treo các request sau.
    const t = await sequelize.transaction();

    try {

        // Kiểm tra email đã tồn tại chưa
        const existingUser = await User.findOne({ where: { email }, transaction: t });
        if (existingUser) {
            await t.rollback();
            return res.status(400).json({ message: 'Email này đã được sử dụng.' });
        }

        // Lấy role Student
        const studentRole = await Role.findOne({ where: { roleName: 'STUDENT' }, transaction: t });
        if (!studentRole) {
            await t.rollback();
            return res.status(500).json({ message: 'Lỗi server: Chưa cấu hình Role cho Học sinh.' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        // Tạo tài khoản User trước
        const newUser = await User.create({
            email,
            password: hashedPassword,
            roleId: studentRole.roleId
        }, { transaction: t });

        // Tìm hồ sơ học sinh đã có sẵn theo fullName + DOB
        const existingStudent = await Student.findOne({ where: { fullName, DOB }, transaction: t });

        if (existingStudent) {
            // Hồ sơ tồn tại — kiểm tra đã có tài khoản chưa
            if (existingStudent.userId !== null) {
                await t.rollback();
                return res.status(400).json({ message: 'Hồ sơ học sinh này đã được liên kết với một tài khoản khác.' });
            }
            // Gán userId vào hồ sơ cũ
            await existingStudent.update({ userId: newUser.userId }, { transaction: t });
        } else {
            // Chưa có hồ sơ — tạo mới hoàn toàn
            await Student.create({
                userId: newUser.userId,
                fullName,
                DOB,
                school: school || null,
                parentPhoneNumber: parentPhoneNumber || null,
                parentEmail: parentEmail || null
            }, { transaction: t });
        }

        await t.commit();
        return res.status(201).json({
            message: 'Đăng ký tài khoản thành công.',
            studentInfo: { email, fullName }
        });

    } catch (err) {
        if (!t.finished) await t.rollback();
        console.error('Lỗi đăng ký:', err);
        return res.status(500).json({ message: 'Đã xảy ra lỗi trong quá trình đăng ký.' });
    }
};


//API đăng xuất
exports.logout = (_req, res) => {
    return res.json({ message: 'Đăng xuất thành công.' });
};
