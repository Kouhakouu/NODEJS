// Template mail kết quả buổi học theo công ty (CMATH, GOMATH, EDUHUB...).
// Admin: tạo / sửa / xoá / xem trước / upload logo. Quản lý: lấy danh sách để chọn khi gửi mail.
const multer = require('multer');
const db = require('../models');

// Lazy-load để cold start không phải nạp handlebars / Cloudinary khi không cần
const emailService = () => require('../services/emailService');
const getUploader = () => require('../config/cloudinary').uploader;

const LOGO_FOLDER = 'cmath-email-logos';
const MAX_LOGO_SIZE = 2 * 1024 * 1024; // 2MB: logo nhúng vào mọi mail nên cần nhẹ

// Dữ liệu mẫu cho bản xem trước — cùng bộ biến controller gửi mail truyền vào template
const SAMPLE_DATA = {
    hasGradedFile: true,
    mail: 'phuhuynh@example.com',
    name: 'Nguyễn Văn A',
    day: '01/12/2026',
    class: 'CG_7S1',
    content: 'Chuyên đề đồng dư',
    comment: 'Con chăm chỉ, tích cực phát biểu.\nCần trình bày cẩn thận hơn.',
    previousContent: 'Chuyên đề chia hết',
    totalTaskLength: '20',
    doneTask: '18/20',
    totalScore: '16/18 ý',
    inCorrectTasks: 'ý 2a, 3b',
    missingTasks: 'ý 5c, 5d',
    presentation: 'Tốt',
    skills: 'Khá',
    classMaxScore: 20,
    classMinScore: 8,
};

const toDto = (t) => ({
    id: t.id,
    companyName: t.companyName,
    subject: t.subject,
    html: t.html,
    logoUrl: t.logoUrl,
    logoPublicId: t.logoPublicId,
    updatedAt: t.updatedAt,
});

const destroyLogo = async (publicId) => {
    if (!publicId) return;
    try {
        await getUploader().destroy(publicId, { resource_type: 'image' });
    } catch (err) {
        console.error('destroyLogo error:', err.message);
    }
};

// Kiểm tra dữ liệu gửi lên, trả về { values } hoặc { error }
const parseBody = (body) => {
    const companyName = String(body?.companyName || '').trim();
    const subject = String(body?.subject || '').trim();
    const html = String(body?.html || '');
    const logoUrl = body?.logoUrl ? String(body.logoUrl).trim() : null;
    const logoPublicId = body?.logoPublicId ? String(body.logoPublicId).trim() : null;

    if (!companyName) return { error: 'Vui lòng nhập tên công ty.' };
    if (companyName.length > 255) return { error: 'Tên công ty quá dài.' };
    if (!subject) return { error: 'Vui lòng nhập tiêu đề mail.' };
    if (subject.length > 500) return { error: 'Tiêu đề mail quá dài (tối đa 500 ký tự).' };
    if (!html.trim()) return { error: 'Vui lòng nhập nội dung HTML của template.' };
    if (logoUrl && !/^https?:\/\//i.test(logoUrl)) return { error: 'Link logo phải bắt đầu bằng http:// hoặc https://' };

    try {
        emailService().validateTemplateSource(html);
    } catch (err) {
        return { error: `Nội dung HTML sai cú pháp Handlebars: ${err.message}` };
    }
    try {
        emailService().validateTemplateSource(subject);
    } catch (err) {
        return { error: `Tiêu đề sai cú pháp Handlebars: ${err.message}` };
    }

    return { values: { companyName, subject, html, logoUrl, logoPublicId: logoUrl ? logoPublicId : null } };
};

const isUniqueError = (err) => err?.name === 'SequelizeUniqueConstraintError';

// GET /email-templates — quản lý (và admin) lấy danh sách để chọn khi gửi mail
const listTemplateOptions = async (req, res) => {
    try {
        const rows = await db.EmailTemplate.findAll({
            attributes: ['id', 'companyName', 'subject', 'logoUrl'],
            order: [['companyName', 'ASC']],
        });
        return res.status(200).json(rows);
    } catch (err) {
        console.error('listTemplateOptions error:', err);
        return res.status(500).json({ message: 'Không tải được danh sách template.' });
    }
};

// GET /admin/email-templates
const listTemplates = async (req, res) => {
    try {
        const rows = await db.EmailTemplate.findAll({ order: [['companyName', 'ASC']] });
        return res.status(200).json(rows.map(toDto));
    } catch (err) {
        console.error('listTemplates error:', err);
        return res.status(500).json({ message: 'Không tải được danh sách template.' });
    }
};

// POST /admin/email-templates
const createTemplate = async (req, res) => {
    const { values, error } = parseBody(req.body);
    if (error) return res.status(400).json({ message: error });
    try {
        const tpl = await db.EmailTemplate.create(values);
        return res.status(201).json(toDto(tpl));
    } catch (err) {
        if (isUniqueError(err)) return res.status(400).json({ message: `Đã có template của công ty "${values.companyName}".` });
        console.error('createTemplate error:', err);
        return res.status(500).json({ message: 'Không tạo được template.' });
    }
};

// PUT /admin/email-templates/:id
const updateTemplate = async (req, res) => {
    const { values, error } = parseBody(req.body);
    if (error) return res.status(400).json({ message: error });
    try {
        const tpl = await db.EmailTemplate.findByPk(req.params.id);
        if (!tpl) return res.status(404).json({ message: 'Không tìm thấy template.' });

        const oldPublicId = tpl.logoPublicId;
        await tpl.update(values);
        // Đổi / bỏ logo thì xoá ảnh cũ trên Cloudinary
        if (oldPublicId && oldPublicId !== tpl.logoPublicId) await destroyLogo(oldPublicId);

        return res.status(200).json(toDto(tpl));
    } catch (err) {
        if (isUniqueError(err)) return res.status(400).json({ message: `Đã có template của công ty "${values.companyName}".` });
        console.error('updateTemplate error:', err);
        return res.status(500).json({ message: 'Không cập nhật được template.' });
    }
};

// DELETE /admin/email-templates/:id
const deleteTemplate = async (req, res) => {
    try {
        const tpl = await db.EmailTemplate.findByPk(req.params.id);
        if (!tpl) return res.status(404).json({ message: 'Không tìm thấy template.' });
        const publicId = tpl.logoPublicId;
        await tpl.destroy();
        await destroyLogo(publicId);
        return res.status(200).json({ message: 'Đã xoá template.' });
    } catch (err) {
        console.error('deleteTemplate error:', err);
        return res.status(500).json({ message: 'Không xoá được template.' });
    }
};

// POST /admin/email-templates/preview  { html, subject, logoUrl } -> { html, subject } đã điền dữ liệu mẫu
const previewTemplate = async (req, res) => {
    const html = String(req.body?.html || '');
    const subject = String(req.body?.subject || '');
    const logoUrl = req.body?.logoUrl ? String(req.body.logoUrl) : null;
    try {
        const result = emailService().renderTemplatePreview({ html, subject, logoUrl }, SAMPLE_DATA);
        return res.status(200).json(result);
    } catch (err) {
        return res.status(400).json({ message: `Template sai cú pháp: ${err.message}` });
    }
};

// POST /admin/email-templates/logo (multipart, field "file") -> { logoUrl, logoPublicId }
const logoMulter = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_LOGO_SIZE },
    fileFilter: (req, file, cb) => {
        if (!/^image\/(png|jpe?g|gif|webp)$/i.test(file.mimetype)) {
            return cb(new Error('Logo phải là ảnh PNG, JPG, GIF hoặc WEBP.'));
        }
        cb(null, true);
    },
}).single('file');

const uploadLogoMiddleware = (req, res, next) => {
    logoMulter(req, res, (err) => {
        if (!err) return next();
        const message = err.code === 'LIMIT_FILE_SIZE' ? 'Logo quá lớn, tối đa 2MB.' : err.message || 'Upload logo thất bại.';
        return res.status(400).json({ message });
    });
};

const uploadLogo = async (req, res) => {
    if (!req.file) return res.status(400).json({ message: 'Chưa chọn file logo.' });
    try {
        const result = await new Promise((resolve, reject) => {
            const stream = getUploader().upload_stream(
                { folder: LOGO_FOLDER, resource_type: 'image' },
                (error, r) => (error ? reject(error) : resolve(r))
            );
            stream.end(req.file.buffer);
        });
        return res.status(200).json({ logoUrl: result.secure_url, logoPublicId: result.public_id });
    } catch (err) {
        console.error('uploadLogo error:', err);
        return res.status(500).json({ message: 'Upload logo lên Cloudinary thất bại.' });
    }
};

module.exports = {
    listTemplateOptions,
    listTemplates,
    createTemplate,
    updateTemplate,
    deleteTemplate,
    previewTemplate,
    uploadLogoMiddleware,
    uploadLogo,
};
