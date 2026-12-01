// services/emailService.js
const nodemailer = require("nodemailer");
const MailComposer = require("nodemailer/lib/mail-composer");
const fs = require("fs");
const path = require("path");
const handlebars = require("handlebars");

// Giữ xuống dòng của văn bản nhiều dòng (nhận xét nhập từ Excel...): Outlook bỏ qua
// white-space: pre-line nên phải đổi \n thành <br>. Escape HTML trước khi chèn thẻ.
handlebars.registerHelper("nl2br", (text) =>
    new handlebars.SafeString(handlebars.escapeExpression(text).replace(/\r\n|\r|\n/g, "<br>"))
);

// cache theo templateName
const templateCache = new Map();

function getTemplate(templateName) {
    if (templateCache.has(templateName)) return templateCache.get(templateName);

    const templatePath = path.join(__dirname, "..", "views", `${templateName}.hbs`);
    const source = fs.readFileSync(templatePath, "utf8");
    const compiled = handlebars.compile(source);

    templateCache.set(templateName, compiled);
    return compiled;
}
function smtpConfig(extra = {}) {
    return {
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT),
        secure: process.env.SMTP_SECURE === "true",
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS,
        },
        tls: {
            rejectUnauthorized: false
        },
        ...extra,
    };
}

function createTransporter() {
    return nodemailer.createTransport(smtpConfig());
}

// SMTP chỉ gửi mail, không tự lưu bản sao vào thư mục Sent (riêng Gmail thì tự lưu).
// Bật IMAP_SAVE_SENT=true để chép mail đã gửi vào Sent qua IMAP, giống Outlook làm khi gửi tay.
function imapConfig() {
    return {
        host: process.env.IMAP_HOST || process.env.SMTP_HOST,
        port: Number(process.env.IMAP_PORT) || 993,
        secure: (process.env.IMAP_SECURE || "true") === "true",
        auth: {
            user: process.env.IMAP_USER || process.env.SMTP_USER,
            pass: process.env.IMAP_PASS || process.env.SMTP_PASS,
        },
        tls: {
            rejectUnauthorized: false
        },
        logger: false,
    };
}

let sentFolderCache = null;

async function resolveSentFolder(client) {
    if (process.env.IMAP_SENT_FOLDER) return process.env.IMAP_SENT_FOLDER;
    if (sentFolderCache) return sentFolderCache;

    const boxes = await client.list();
    const found = boxes.find(b => b.specialUse === "\\Sent")
        || boxes.find(b => /^(INBOX[./])?Sent( Items| Messages)?$/i.test(b.path));
    if (!found) throw new Error("Không tìm thấy thư mục Sent trên IMAP, hãy đặt IMAP_SENT_FOLDER");

    sentFolderCache = found.path;
    return sentFolderCache;
}

// Chép các mail (raw MIME) vào thư mục Sent trên 1 kết nối IMAP.
// Trả về mảng boolean theo đúng thứ tự raws: true = đã lưu. Không bao giờ throw,
// vì mail đã gửi đi rồi, lỗi lưu bản sao không được làm hỏng kết quả gửi.
async function saveToSentFolder(raws) {
    if (raws.length === 0) return [];

    // Lazy-load để không nạp imapflow khi không bật tính năng
    const { ImapFlow } = require("imapflow");
    const client = new ImapFlow(imapConfig());
    client.on("error", err => console.error("IMAP error:", err.message));

    const saved = raws.map(() => false);
    try {
        await client.connect();
        const folder = await resolveSentFolder(client);
        for (let i = 0; i < raws.length; i++) {
            try {
                await client.append(folder, raws[i], ["\\Seen"]);
                saved[i] = true;
            } catch (err) {
                console.error("saveToSentFolder append error:", err.message);
            }
        }
    } catch (err) {
        console.error("saveToSentFolder error:", err.message);
    } finally {
        await client.logout().catch(() => {});
    }
    return saved;
}

// Dựng sẵn mail thành raw MIME để bản gửi đi và bản lưu vào Sent giống hệt nhau (cùng Message-ID)
async function composeRaw(mail) {
    const node = new MailComposer(mail).compile();
    return { raw: await node.build(), envelope: node.getEnvelope() };
}

// Logo nhúng trực tiếp vào mail (cid), vì Gmail/Outlook chặn ảnh data URI
const LESSON_RESULT_ATTACHMENTS = [{
    filename: "cmath-logo.png",
    path: path.join(__dirname, "..", "views", "images", "cmath-logo.png"),
    cid: "cmath-logo",
}];

async function sendTemplatedEmail({ to, subject, templateName, data, attachments }) {
    const transporter = createTransporter();
    const template = getTemplate(templateName);
    const html = template(data);

    const { raw, envelope } = await composeRaw({
        from: process.env.MAIL_FROM || process.env.SMTP_USER,
        to,
        subject,
        html,
        attachments,
    });

    const info = await transporter.sendMail({ envelope, raw });

    if (process.env.IMAP_SAVE_SENT === "true") {
        [info.savedToSent] = await saveToSentFolder([raw]);
    }
    return info;
}

async function sendLessonResultEmail({ to, subject, data }) {
    return sendTemplatedEmail({
        to,
        subject,
        templateName: "lesson-result",
        data,
        attachments: LESSON_RESULT_ATTACHMENTS,
    });
}

// Gửi nhiều email cùng template trên 1 transporter pool (tối đa 3 kết nối SMTP),
// thay vì mở 1 kết nối mới cho từng email như sendTemplatedEmail.
// items: [{ to, subject, data, meta, attachments? }] -> trả về kết quả allSettled theo đúng thứ tự items.
// item.attachments (nếu có) được gửi thêm sau các attachments dùng chung.
// Khi bật IMAP_SAVE_SENT, mỗi kết quả thành công có thêm value.savedToSent (true/false).
// render (tuỳ chọn): hàm data -> html, dùng cho template lưu trong DB thay vì file .hbs
async function sendBatchTemplatedEmails({ items, templateName, render, attachments }) {
    if (!items || items.length === 0) return [];

    const template = render || getTemplate(templateName);
    const transporter = nodemailer.createTransport(
        smtpConfig({ pool: true, maxConnections: 3 })
    );

    const raws = [];
    let results;
    try {
        results = await Promise.allSettled(
            items.map(async (item, i) => {
                const { raw, envelope } = await composeRaw({
                    from: process.env.MAIL_FROM || process.env.SMTP_USER,
                    to: item.to,
                    subject: item.subject,
                    html: template(item.data),
                    attachments: [...(attachments || []), ...(item.attachments || [])],
                });
                raws[i] = raw;
                return transporter.sendMail({ envelope, raw });
            })
        );
    } finally {
        transporter.close();
    }

    if (process.env.IMAP_SAVE_SENT === "true") {
        // Chỉ lưu những mail đã gửi thành công
        const sentIndexes = results
            .map((r, i) => (r.status === "fulfilled" ? i : -1))
            .filter(i => i >= 0);
        const saved = await saveToSentFolder(sentIndexes.map(i => raws[i]));
        sentIndexes.forEach((idx, k) => {
            results[idx].value.savedToSent = saved[k];
        });
    }

    return results;
}

// ===== Template mail kết quả lưu trong DB (bảng EmailTemplates, mỗi công ty 1 template) =====
// Trong html: <img src="cid:logo"> = logo công ty (logoUrl), <img src="cid:cmath-logo"> = logo CMATH có sẵn.
const CID_LOGO_RE = /cid:logo(?![\w-])/;
const CID_CMATH_LOGO_RE = /cid:cmath-logo(?![\w-])/;

// Cache theo id + updatedAt: admin sửa template thì updatedAt đổi, tự biên dịch lại
const dbTemplateCache = new Map();

function compileDbTemplate(tpl) {
    const key = `${tpl.id}:${new Date(tpl.updatedAt).getTime()}`;
    if (dbTemplateCache.has(key)) return dbTemplateCache.get(key);
    const compiled = {
        html: handlebars.compile(tpl.html),
        // Tiêu đề là text thuần, không escape HTML (tránh "&amp;" trong subject)
        subject: handlebars.compile(tpl.subject, { noEscape: true }),
    };
    dbTemplateCache.set(key, compiled);
    return compiled;
}

// Kiểm tra cú pháp Handlebars trước khi lưu (compile() chỉ báo lỗi lúc render). Throw nếu sai.
function validateTemplateSource(source) {
    handlebars.precompile(source);
}

function logoExt(url) {
    const m = /\.(png|jpe?g|gif|webp|svg)(?:$|\?)/i.exec(url || "");
    return m ? m[1].toLowerCase() : "png";
}

function dbTemplateAttachments(tpl) {
    const list = [];
    if (CID_CMATH_LOGO_RE.test(tpl.html)) list.push(...LESSON_RESULT_ATTACHMENTS);
    if (tpl.logoUrl && CID_LOGO_RE.test(tpl.html)) {
        list.push({ filename: `logo.${logoExt(tpl.logoUrl)}`, href: tpl.logoUrl, cid: "logo" });
    }
    return list;
}

function renderSubject(tpl, data) {
    if (!tpl) return "[CMATH EDUCATION] ĐÁNH GIÁ KẾT QUẢ HỌC TẬP";
    return compileDbTemplate(tpl).subject(data).trim();
}

// Bản xem trước cho admin: thay cid: bằng link/data URI để trình duyệt hiển thị được logo
let cmathLogoDataUri = null;
function renderTemplatePreview({ html, subject, logoUrl }, data) {
    if (!cmathLogoDataUri) {
        const buf = fs.readFileSync(LESSON_RESULT_ATTACHMENTS[0].path);
        cmathLogoDataUri = `data:image/png;base64,${buf.toString("base64")}`;
    }
    const rendered = handlebars.compile(html)(data)
        .replace(new RegExp(CID_CMATH_LOGO_RE.source, "g"), cmathLogoDataUri)
        .replace(new RegExp(CID_LOGO_RE.source, "g"), logoUrl || "");
    return {
        html: rendered,
        subject: handlebars.compile(subject, { noEscape: true })(data).trim(),
    };
}

// template: bản ghi EmailTemplate (công ty quản lý chọn). Không truyền thì dùng file lesson-result.hbs như cũ.
async function sendLessonResultEmailsBatch(items, template) {
    if (template) {
        return sendBatchTemplatedEmails({
            items,
            render: compileDbTemplate(template).html,
            attachments: dbTemplateAttachments(template),
        });
    }
    return sendBatchTemplatedEmails({
        items,
        templateName: "lesson-result",
        attachments: LESSON_RESULT_ATTACHMENTS,
    });
}

async function sendQuizSubmissionEmail({ to, subject, data }) {
    return sendTemplatedEmail({
        to,
        subject,
        templateName: "quiz-submission",
        data,
    });
}

async function sendQuizResultEmail({ to, subject, data }) {
    return sendTemplatedEmail({
        to,
        subject,
        templateName: "quiz-result",
        data,
    });
}

async function sendAssistantCodeEmail({ to, subject, data }) {
    return sendTemplatedEmail({
        to,
        subject,
        templateName: "assistant-code",
        data,
    });
}

module.exports = { sendLessonResultEmail, sendLessonResultEmailsBatch, renderSubject, renderTemplatePreview, validateTemplateSource, sendQuizSubmissionEmail, sendQuizResultEmail, sendAssistantCodeEmail };