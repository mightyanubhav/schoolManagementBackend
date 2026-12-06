import { Router } from "express";
import { readFile } from "node:fs/promises";
import mongoose from "mongoose";
import PDFDocument from "pdfkit";
import { z } from "zod";
import Salary from "../models/Salary.js";
import Teacher from "../models/Teacher.js";
import User from "../models/User.js";
import { auth, role } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { parsePagination, setPaginationHeaders } from "../utils/pagination.js";
import { formatDate } from "../utils/date.js";

const SCHOOL_NAME = "Baal Niketan School";
const SCHOOL_ADDRESS = "Jonki, Basua, Aurai, Muzaffarpur 843321";
const SCHOOL_LOGO_PATH = new URL("../assets/schoolLogo.png", import.meta.url);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const r = Router();
r.use(auth());

const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Invalid record id");
const listQuerySchema = z.object({
  teacher: objectId.optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  status: z.enum(["paid", "partial", "due"]).optional(),
  q: z.string().trim().max(100).optional(),
});
const schema = z.object({
  teacher: z.string().regex(/^[a-f\d]{24}$/i, "Invalid teacher"),
  month: z.coerce.number().int().min(1).max(12),
  year: z.coerce.number().int().min(2000).max(2100),
  amount: z.coerce.number().positive().max(1_000_000_000),
  paidAmount: z.coerce.number().nonnegative().max(1_000_000_000).optional(),
  status: z.enum(["paid", "partial", "due"]),
  paidDate: z.preprocess((value) => value === "" || value == null ? undefined : value, z.coerce.date().optional()),
  remarks: z.string().trim().max(500).optional(),
}).superRefine((value, ctx) => {
  const paidAmount = value.paidAmount || 0;
  if (value.status === "paid" && value.paidAmount !== value.amount) {
    ctx.addIssue({ code: "custom", path: ["paidAmount"], message: "Paid amount must equal salary amount" });
  }
  if (value.status === "partial" && (paidAmount <= 0 || paidAmount >= value.amount)) {
    ctx.addIssue({ code: "custom", path: ["paidAmount"], message: "Partial paid amount must be between zero and salary amount" });
  }
  if (value.status === "due" && paidAmount !== 0) {
    ctx.addIssue({ code: "custom", path: ["paidAmount"], message: "Due salary cannot have a paid amount" });
  }
  if ((value.paidAmount || 0) > value.amount) {
    ctx.addIssue({ code: "custom", path: ["paidAmount"], message: "Paid amount cannot exceed salary amount" });
  }
});

// Admins see every record; a teacher sees only their own salary records (read-only).
r.get("/", role("admin", "teacher"), async (req, res, next) => {
  try {
    const parsedQuery = listQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) return res.status(400).json({ error: "Invalid salary filters" });
    const pagination = parsePagination(req, res);
    if (!pagination) return;
    const query = parsedQuery.data;
    const filter = {};
    if (query.teacher) filter.teacher = new mongoose.Types.ObjectId(query.teacher);
    if (query.month) filter.month = query.month;
    if (query.year) filter.year = query.year;
    if (query.status) filter.status = query.status;
    if (req.user.role === "teacher") {
      const teacher = await Teacher.findOne({ user: req.user.id }).select("_id");
      if (!teacher) return res.status(404).json({ error: "Teacher record not found" });
      filter.teacher = teacher._id;
    } else if (query.q) {
      const q = query.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const users = await User.find({ name: { $regex: q, $options: "i" } }).select("_id");
      const teachers = await Teacher.find({
        $or: [{ employeeId: { $regex: q, $options: "i" } }, { user: { $in: users.map((user) => user._id) } }],
      }).select("_id");
      const matchingIds = teachers.map((teacher) => teacher._id);
      if (filter.teacher) {
        filter.teacher = matchingIds.some((id) => String(id) === String(filter.teacher)) ? filter.teacher : { $in: [] };
      } else {
        filter.teacher = { $in: matchingIds };
      }
    }
    const [salaries, summary] = await Promise.all([
      Salary.find(filter)
        .populate({ path: "teacher", populate: { path: "user", select: "name email" } })
        .sort({ year: -1, month: -1, createdAt: -1 }).skip(pagination.skip).limit(pagination.limit),
      Salary.aggregate([{ $match: filter }, { $group: {
        _id: null,
        total: { $sum: 1 },
        amount: { $sum: "$amount" },
        paidAmount: { $sum: "$paidAmount" },
      } }]),
    ]);
    const totals = summary[0] || { total: 0, amount: 0, paidAmount: 0 };
    const total = totals.total;
    setPaginationHeaders(res, { ...pagination, total });
    res.set({ "X-Total-Amount": String(totals.amount), "X-Total-Paid": String(totals.paidAmount) });
    res.json(salaries);
  } catch (e) { next(e); }
});

// The signed-in teacher's own pay profile and lifetime totals.
r.get("/me", role("teacher"), async (req, res, next) => {
  try {
    const teacher = await Teacher.findOne({ user: req.user.id }).populate("user", "name email").select("employeeId salary joinDate user");
    if (!teacher) return res.status(404).json({ error: "Your teacher profile was not found. Please contact the administrator." });
    const [totals] = await Salary.aggregate([
      { $match: { teacher: teacher._id } },
      { $group: { _id: null, records: { $sum: 1 }, amount: { $sum: "$amount" }, paidAmount: { $sum: "$paidAmount" } } },
    ]);
    const lastPaid = await Salary.findOne({ teacher: teacher._id, status: { $in: ["paid", "partial"] } })
      .sort({ year: -1, month: -1 }).select("month year paidAmount paidDate");
    res.json({
      name: teacher.user?.name || "",
      employeeId: teacher.employeeId,
      monthlySalary: teacher.salary ?? null,
      joinDate: teacher.joinDate || null,
      records: totals?.records || 0,
      totalAmount: totals?.amount || 0,
      totalPaid: totals?.paidAmount || 0,
      lastPaid,
    });
  } catch (e) { next(e); }
});

// Salary slip PDF: admins for any record, teachers only for their own.
r.get("/:id/slip", role("admin", "teacher"), async (req, res, next) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(400).json({ error: "Invalid salary id" });
    const salary = await Salary.findById(req.params.id)
      .populate({ path: "teacher", populate: { path: "user", select: "name email" } });
    if (!salary) return res.status(404).json({ error: "Salary record not found" });
    if (req.user.role === "teacher" && String(salary.teacher?.user?._id) !== String(req.user.id)) {
      return res.status(403).json({ error: "You can only download your own salary slips" });
    }
    const logo = await readFile(SCHOOL_LOGO_PATH);
    const money = (amount) => `Rs. ${Number(amount || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    const period = `${MONTHS[salary.month - 1]} ${salary.year}`;
    const fileId = `${salary.teacher?.employeeId || "teacher"}-${salary.year}-${String(salary.month).padStart(2, "0")}`.replace(/[^a-z\d_-]/gi, "_");

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="salary-slip-${fileId}.pdf"`);
    const doc = new PDFDocument({ size: "A4", margin: 40 });
    doc.pipe(res);
    const x = 40;
    const width = 515;
    const ink = "#172033";
    const maroon = "#8c1722";

    doc.image(logo, x, 34, { fit: [70, 70] });
    doc.fillColor(maroon).font("Times-Bold").fontSize(24).text(SCHOOL_NAME, x + 80, 44, { width: width - 160, align: "center", lineBreak: false });
    doc.fillColor(ink).font("Times-Roman").fontSize(11).text(SCHOOL_ADDRESS, x + 80, 74, { width: width - 160, align: "center", lineBreak: false });
    doc.moveTo(x, 116).lineTo(x + width, 116).lineWidth(1).strokeColor("#334155").stroke();
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(14).text(`SALARY SLIP — ${period.toUpperCase()}`, x, 130, { width, align: "center" });

    const row = (top, label, value, options = {}) => {
      doc.save().lineWidth(0.6).strokeColor("#94a3b8").rect(x, top, width, 26).stroke().restore();
      doc.fillColor("#475569").font("Helvetica").fontSize(10).text(label, x + 10, top + 8, { width: 200, lineBreak: false });
      doc.fillColor(options.color || ink).font(options.bold ? "Helvetica-Bold" : "Helvetica").fontSize(10.5)
        .text(value, x + 210, top + 8, { width: width - 220, align: "right", lineBreak: false, ellipsis: true });
    };
    let y = 166;
    [
      ["Teacher name", salary.teacher?.user?.name || "—"],
      ["Employee ID", salary.teacher?.employeeId || "—"],
      ["Pay period", period],
    ].forEach(([label, value]) => { row(y, label, value); y += 26; });
    y += 16;
    const due = Math.max(0, salary.amount - salary.paidAmount);
    row(y, "Salary amount", money(salary.amount), { bold: true }); y += 26;
    row(y, "Amount paid", money(salary.paidAmount), { color: "#15803d", bold: true }); y += 26;
    row(y, "Balance due", money(due), { color: due ? "#b91c1c" : ink, bold: true }); y += 26;
    row(y, "Payment status", salary.status.charAt(0).toUpperCase() + salary.status.slice(1)); y += 26;
    row(y, "Paid on", salary.paidDate ? formatDate(salary.paidDate) : "—"); y += 26;
    if (salary.remarks) {
      y += 16;
      doc.fillColor("#475569").font("Helvetica").fontSize(10).text("Remarks", x, y);
      doc.fillColor(ink).font("Helvetica").fontSize(10.5).text(salary.remarks, x, y + 15, { width });
      y = doc.y;
    }
    doc.fillColor("#64748b").font("Helvetica").fontSize(9)
      .text(`Generated on ${formatDate(new Date())}. This is a computer-generated slip and needs no signature.`, x, Math.max(y + 40, 520), { width, align: "center" });
    doc.end();
  } catch (e) { next(e); }
});

r.post("/", role("admin"), validate(schema), async (req, res, next) => {
  try {
    if (!(await Teacher.exists({ _id: req.body.teacher }))) return res.status(404).json({ error: "Teacher not found" });
    const existing = await Salary.findOne({
      teacher: req.body.teacher,
      month: req.body.month,
      year: req.body.year,
    });
    if (existing) return res.status(409).json({ error: "Salary already exists for this teacher and month" });
    const paidAmount = req.body.status === "due" ? 0 : req.body.paidAmount || 0;
    const paidDate = req.body.status === "due" ? undefined : req.body.paidDate;
    res.status(201).json(await Salary.create({ ...req.body, paidAmount, paidDate }));
  } catch (e) { next(e); }
});

r.put("/:id", role("admin"), validate(schema), async (req, res, next) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(400).json({ error: "Invalid salary id" });
    if (!(await Teacher.exists({ _id: req.body.teacher }))) return res.status(404).json({ error: "Teacher not found" });
    const duplicate = await Salary.findOne({
      teacher: req.body.teacher,
      month: req.body.month,
      year: req.body.year,
      _id: { $ne: req.params.id },
    }).select("_id");
    if (duplicate) return res.status(409).json({ error: "Salary already exists for this teacher and month" });
    const paidAmount = req.body.status === "due" ? 0 : req.body.paidAmount || 0;
    const { paidDate, ...fields } = req.body;
    // A due salary has no payment date; otherwise keep (or clear) whatever the admin entered.
    const update = req.body.status !== "due" && paidDate
      ? { $set: { ...fields, paidAmount, paidDate } }
      : { $set: { ...fields, paidAmount }, $unset: { paidDate: 1 } };
    const salary = await Salary.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true });
    if (!salary) return res.status(404).json({ error: "Salary record not found" });
    res.json(salary);
  } catch (e) { next(e); }
});

r.delete("/:id", role("admin"), async (req, res, next) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(400).json({ error: "Invalid salary id" });
    await Salary.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

export default r;
