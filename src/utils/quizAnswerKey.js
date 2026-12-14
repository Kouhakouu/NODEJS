// Đáp án chuẩn bài test nội quy trợ giảng — NGUỒN DUY NHẤT cho backend.
// Phải đồng bộ với REACTJS/src/app/quiz/page.tsx (correctOptionId của từng câu).
// Dùng ở: assistantController (cấp mã kích hoạt) và managerController (mail kết quả quiz).
const QUIZ_ANSWER_KEY = Object.freeze({
    q1: 'c', q2: 'd', q3: 'b', q4: 'c', q5: 'b', q6: 'c', q7: 'b', q8: 'c',
    q9: 'a', q10: 'c', q11: 'b', q12: 'c', q13: 'b', q14: 'b', q15: 'b',
    q16: 'c', q17: 'c', q18: 'a', q19: 'b', q20: 'b', q21: 'd', q22: 'c',
    q23: 'c', q24: 'c', q25: 'b'
});

const QUIZ_QUESTION_COUNT = Object.keys(QUIZ_ANSWER_KEY).length;

module.exports = { QUIZ_ANSWER_KEY, QUIZ_QUESTION_COUNT };
