import mongoose from "mongoose";

const markSchema = new mongoose.Schema({
  student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true },
  marks: { type: Number, required: true },
  maxMarks: { type: Number, default: 100 },
  attendance: { type: String, enum: ["present", "absent"], default: "present" },
});

const examSchema = new mongoose.Schema(
  {
    groupId: { type: String, trim: true, index: true },
    name: { type: String, required: true },
    term: String,
    // Academic session chosen when the exam is created (e.g. "2026-2027"); empty = not printed.
    session: { type: String, trim: true, match: [/^(?:\d{4}-\d{4})?$/, "Academic session must look like 2026-2027"] },
    class: { type: mongoose.Schema.Types.ObjectId, ref: "Class", required: true },
    subject: { type: mongoose.Schema.Types.ObjectId, ref: "Subject", required: true },
    students: [{ type: mongoose.Schema.Types.ObjectId, ref: "Student" }],
    // Students the school has handed the admit card to: only they can download it from their own login.
    // Kept on every exam of a group, so the whole group shares one list.
    admitCardAccess: [{ type: mongoose.Schema.Types.ObjectId, ref: "Student" }],
    date: Date,
    // Exam shift chosen manually: 1 = First, 2 = Second, 3 = Third, 4 = Fourth.
    shift: { type: Number, min: 1, max: 4 },
    // Start time of the exam (stored as 24-hour HH:MM, displayed in 12-hour format).
    time: { type: String, match: [/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Exam start time must use HH:MM format"] },
    endTime: { type: String, match: [/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Exam end time must use HH:MM format"] },
    maxMarks: { type: Number, required: true, min: 0, default: 100 },
    passMarks: { type: Number, required: true, min: 0, default: 33 },
    marks: [markSchema],
    status: { type: String, enum: ["draft", "published"], default: "draft" },
    publishedAt: Date,
  },
  { timestamps: true }
);

export default mongoose.model("Exam", examSchema);
