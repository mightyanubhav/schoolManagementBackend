import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import Fee from "../models/Fee.js";
import FeeStructure from "../models/FeeStructure.js";
import FeePayment from "../models/FeePayment.js";
import MiscFee, { MISC_FEE_CATEGORIES } from "../models/MiscFee.js";
import Student from "../models/Student.js";
import User from "../models/User.js";
import { auth, role } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { parsePagination, setPaginationHeaders } from "../utils/pagination.js";
import { reportRateLimit } from "../middleware/rateLimits.js";

const r = Router();
r.use(auth());

const feeItems = [
  ["admissionFee", "Admission Fee"],
  ["securityDeposit", "Security Deposit"],
  ["registrationFee", "Registration Fee"],
  ["examinationFee", "Examination Fee"],
  ["computerEducationFee", "Computer Education Fee"],
  ["tieBelt", "Tie + Belt"],
  ["idCard", "ID Card"],
  ["schoolDiary", "School Diary"],
  ["classPicnic", "Class Picnic"],
  ["schoolTrip", "School Trip"],
  ["lateFee", "Late Fee"],
  ["shoesSocks", "Shoes + Socks"],
  ["books", "Books"],
  ["dressFee", "Dress Fee"],
  ["previousDues", "Previous Dues"],
];

const structureSchema = z.object({
  admissionFee: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  securityDeposit: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  schoolFee: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  registrationFee: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  examinationFee: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  computerEducationFee: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  tieBelt: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  idCard: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  schoolDiary: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  classPicnic: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  schoolTrip: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  lateFee: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  shoesSocks: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  books: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  dressFee: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  previousDues: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  monthlyFee: z.coerce.number().nonnegative().max(1_000_000_000).default(0),
  // "YYYY-MM": first month the monthly school fee is charged.
  billingStart: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Choose the month fees start from").optional(),
});

const objectIdString = z.string().regex(/^[a-f\d]{24}$/i, "Invalid record id");
const paymentSchema = z.object({
  student: z.string().regex(/^[a-f\d]{24}$/i, "Invalid student"),
  type: z.enum(["one-time", "monthly", "misc", "advance"]),
  miscFee: objectIdString.optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  // Cash received at the counter. Anything above the due is saved as advance.
  paidAmount: z.coerce.number().nonnegative().max(1_000_000_000),
  // Settle the due from the student's advance balance first.
  useAdvance: z.boolean().optional().default(false),
  remarks: z.string().trim().max(500).optional(),
}).superRefine((value, ctx) => {
  if (value.type === "advance" && !(value.paidAmount > 0)) {
    ctx.addIssue({ code: "custom", path: ["paidAmount"], message: "Enter the advance amount received" });
  }
  if (value.type === "monthly" && (value.month == null || value.year == null)) {
    ctx.addIssue({ code: "custom", path: ["month"], message: "Month and year are required for monthly payments" });
  }
  if (value.type === "misc" && !value.miscFee) {
    ctx.addIssue({ code: "custom", path: ["miscFee"], message: "Select the miscellaneous charge being paid" });
  }
});
const optionalDate = z.preprocess((value) => value === "" || value == null ? undefined : value, z.coerce.date().optional());
const miscFeeFields = {
  category: z.enum(MISC_FEE_CATEGORIES).default("other"),
  title: z.string().trim().min(1, "Enter what the charge is for").max(120),
  quantity: z.coerce.number().int().min(1).max(1000).default(1),
  unitPrice: z.coerce.number().positive("Amount must be greater than zero").max(1_000_000_000),
  chargedOn: optionalDate,
  dueDate: optionalDate,
  remarks: z.string().trim().max(500).optional(),
};
const createMiscFeeSchema = z.object({
  student: objectIdString,
  ...miscFeeFields,
  // Optional amount collected at the counter when the charge is added (e.g. uniform paid on the spot).
  collectNow: z.preprocess((value) => value === "" || value == null ? 0 : value, z.coerce.number().nonnegative().max(1_000_000_000)),
});
const updateMiscFeeSchema = z.object(miscFeeFields);
const feeReportQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  q: z.string().trim().max(100).optional(),
});
const legacyFeeQuerySchema = z.object({
  student: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  status: z.enum(["pending", "paid", "partial"]).optional(),
});
const studentSearchSchema = z.object({ q: z.string().trim().max(100).optional() });

const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const feeItemLabels = new Map(feeItems);

function sumItems(items) {
  return items.reduce((total, item) => total + (item.amount || 0), 0);
}

function recurringSchoolFee(structure) {
  return structure?.schoolFee || structure?.monthlyFee || 0;
}

// First billed month for a student's monthly school fee: the later of the fee structure's
// billing start (or the month it was created) and the admission month.
function billingStartOf(structure, student) {
  const base = structure?.billingStart || structure?.createdAt;
  let start = base ? { year: new Date(base).getFullYear(), month: new Date(base).getMonth() + 1 } : null;
  if (student?.admissionDate) {
    const admission = new Date(student.admissionDate);
    const admitted = { year: admission.getFullYear(), month: admission.getMonth() + 1 };
    if (!start || comparePeriod(admitted, start) > 0) start = admitted;
  }
  return start;
}

function comparePeriod(a, b) {
  return (a.year - b.year) * 12 + (a.month - b.month);
}

function isBilledPeriod(start, year, month) {
  return !start || comparePeriod({ year, month }, start) >= 0;
}

// Unused advance per student: cash saved as advance minus advance already applied to fees.
async function advanceBalances(studentIds) {
  const rows = await FeePayment.aggregate([
    { $match: { student: { $in: studentIds } } },
    { $group: {
      _id: "$student",
      added: { $sum: { $ifNull: ["$advanceAdded", 0] } },
      used: { $sum: { $ifNull: ["$advanceUsed", 0] } },
    } },
  ]);
  return new Map(rows.map((row) => [String(row._id), Math.max(0, roundMoney(row.added - row.used))]));
}

function newReceiptNo() {
  return `F-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
}

function roundMoney(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

const miscCategoryLabels = {
  uniform: "Uniform", tie: "Tie", belt: "Belt", idCard: "ID Card", schoolDiary: "School Diary", books: "Books", stationery: "Stationery", shoes: "Shoes / Socks", trip: "Trip / Picnic",
  event: "Event / Function", exam: "Exam / Board", transport: "Transport", fine: "Fine / Penalty", other: "Other",
};

function miscFeeLabel(fee) {
  const quantity = fee.quantity > 1 ? ` × ${fee.quantity}` : "";
  return `${fee.title}${quantity}`;
}

// Loads miscellaneous charges with how much has been paid against each one.
async function miscFeesWithBalance(filter) {
  const fees = await MiscFee.find(filter).sort({ chargedOn: -1, _id: -1 }).lean();
  if (!fees.length) return [];
  const paid = await FeePayment.aggregate([
    { $match: { type: "misc", miscFee: { $in: fees.map((fee) => fee._id) } } },
    { $group: { _id: "$miscFee", paidAmount: { $sum: "$paidAmount" }, lastPaidAt: { $max: "$paidAt" } } },
  ]);
  const paidById = new Map(paid.map((item) => [String(item._id), item]));
  return fees.map((fee) => {
    const payment = paidById.get(String(fee._id));
    const paidAmount = payment?.paidAmount || 0;
    return {
      ...fee,
      categoryLabel: miscCategoryLabels[fee.category] || "Other",
      paidAmount,
      dueAmount: Math.max(0, roundMoney(fee.amount - paidAmount)),
      lastPaidAt: payment?.lastPaidAt || null,
    };
  });
}

function miscSummary(fees) {
  const total = fees.reduce((sum, fee) => sum + fee.amount, 0);
  const paid = fees.reduce((sum, fee) => sum + fee.paidAmount, 0);
  return { total, paid, due: fees.reduce((sum, fee) => sum + fee.dueAmount, 0), count: fees.length };
}

function obligationItems(structure) {
  return feeItems
    .map(([key, name]) => ({ name, amount: structure[key] || 0 }))
    .filter((item) => item.amount > 0);
}

r.get("/me", role("student"), async (req, res, next) => {
  try {
    const pagination = parsePagination(req, res);
    if (!pagination) return;
    const student = await Student.findOne({ user: req.user.id })
      .select("admissionNo rollNo section class user admissionDate")
      .populate("user", "name")
      .populate("class", "name section");
    if (!student) return res.status(404).json({ error: "Student record not found" });

    const [structure, paymentTotals, payments, paymentCount, legacyFees] = await Promise.all([
      FeeStructure.findOne({ student: student._id }).lean(),
      FeePayment.aggregate([
        { $match: { student: student._id } },
        { $group: {
          _id: { type: "$type", month: "$month", year: "$year" },
          paidAmount: { $sum: "$paidAmount" },
        } },
      ]),
      FeePayment.find({ student: student._id }).sort({ paidAt: -1, _id: -1 })
        .skip(pagination.skip).limit(pagination.limit).lean(),
      FeePayment.countDocuments({ student: student._id }),
      Fee.find({ student: student._id }).sort({ dueDate: 1, createdAt: -1 }).lean(),
    ]);
    const [miscFees, advanceByStudent] = await Promise.all([
      miscFeesWithBalance({ student: student._id }),
      advanceBalances([student._id]),
    ]);
    const misc = miscSummary(miscFees);
    const oneTimePaid = paymentTotals.find((item) => item._id.type === "one-time")?.paidAmount || 0;
    const monthlyPayments = paymentTotals.filter((item) => item._id.type === "monthly");
    const monthlyPaymentsByPeriod = new Map(monthlyPayments.map((item) => [
      `${item._id.year}-${item._id.month}`,
      item.paidAmount,
    ]));

    const now = new Date();
    const academicYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const billingStart = billingStartOf(structure, student);
    const oneTimeItems = structure ? obligationItems(structure) : [];
    const oneTimeTotal = sumItems(oneTimeItems);
    const monthlyFee = recurringSchoolFee(structure);
    const monthlyDues = Array.from({ length: 12 }, (_, index) => {
      const month = (index + 3) % 12 + 1;
      const year = month < 4 ? academicYear + 1 : academicYear;
      if (!isBilledPeriod(billingStart, year, month)) return null;
      const paidAmount = monthlyPaymentsByPeriod.get(`${year}-${month}`) || 0;
      const dueAmount = Math.max(0, monthlyFee - paidAmount);
      const isFuturePeriod = year > now.getFullYear() || (year === now.getFullYear() && month > now.getMonth() + 1);
      const isPastPeriod = year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1);
      return {
        month,
        year,
        totalFee: monthlyFee,
        paidAmount,
        dueAmount,
        state: dueAmount === 0 ? "paid" : isFuturePeriod ? "upcoming" : isPastPeriod ? "overdue" : "due",
        isFuture: isFuturePeriod,
      };
    }).filter((item) => item?.totalFee > 0);

    setPaginationHeaders(res, { ...pagination, total: paymentCount });
    res.json({
      student,
      academicYear,
      structure: structure ? {
        items: oneTimeItems,
        oneTimeTotal,
        oneTimePaid,
        oneTimeDue: Math.max(0, oneTimeTotal - oneTimePaid),
        schoolFee: monthlyFee,
        monthlyFee,
      } : null,
      monthlyDues,
      billingStart,
      advanceBalance: advanceByStudent.get(String(student._id)) || 0,
      miscFees,
      miscSummary: misc,
      // Totals cover only months up to the current one. Upcoming months count
      // only for what has already been paid in advance.
      totals: {
        total: oneTimeTotal + monthlyDues.reduce((total, item) => total + (item.isFuture ? item.paidAmount : item.totalFee), 0) + misc.total,
        paid: oneTimePaid + monthlyDues.reduce((total, item) => total + item.paidAmount, 0) + misc.paid,
        due: Math.max(0, oneTimeTotal - oneTimePaid) + monthlyDues.reduce((total, item) => total + (item.isFuture ? 0 : item.dueAmount), 0) + misc.due,
      },
      payments,
      paymentSummary: {
        oneTimePaid,
        monthlyPaid: monthlyPayments.reduce((total, item) => total + item.paidAmount, 0),
        monthlyPeriodCount: monthlyPayments.length,
      },
      legacyFees: legacyFees.map((fee) => ({
        ...fee,
        paidAmount: fee.status === "paid" ? fee.amount : null,
        label: feeItemLabels.get(fee.title) || fee.title,
      })),
    });
  } catch (e) { next(e); }
});

r.get("/parent", role("parent"), async (req, res, next) => {
  try {
    const now = new Date();
    const academicYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const children = await Student.find({ parentUser: req.user.id })
      .select("admissionNo rollNo class user admissionDate")
      .populate("user", "name")
      .populate("class", "name section")
      .lean();
    if (!children.length) return res.json({ academicYear, month: now.getMonth() + 1, year: now.getFullYear(), children: [] });

    const studentIds = children.map((student) => student._id);
    const [structures, paymentTotals, miscFees, legacyFees, advanceByStudent] = await Promise.all([
      FeeStructure.find({ student: { $in: studentIds } }).lean(),
      FeePayment.aggregate([
        { $match: { student: { $in: studentIds } } },
        { $group: {
          _id: { student: "$student", type: "$type", month: "$month", year: "$year" },
          paidAmount: { $sum: "$paidAmount" },
        } },
      ]),
      miscFeesWithBalance({
        student: { $in: studentIds },
        chargedOn: { $lt: new Date(now.getFullYear(), now.getMonth() + 1, 1) },
      }),
      Fee.find({
        student: { $in: studentIds },
        $or: [
          { dueDate: { $exists: false } },
          { dueDate: null },
          { dueDate: { $lt: new Date(now.getFullYear(), now.getMonth() + 1, 1) } },
        ],
      }).sort({ dueDate: 1, createdAt: -1 }).lean(),
      advanceBalances(studentIds),
    ]);

    const structureByStudent = new Map(structures.map((item) => [String(item.student), item]));
    const paidByStudentPeriod = new Map(paymentTotals.map((item) => [
      `${item._id.student}:${item._id.type}:${item._id.year || ""}:${item._id.month || ""}`,
      item.paidAmount,
    ]));
    const miscByStudent = new Map();
    for (const fee of miscFees) {
      const key = String(fee.student);
      const list = miscByStudent.get(key) || [];
      list.push(fee);
      miscByStudent.set(key, list);
    }
    const legacyByStudent = new Map();
    for (const fee of legacyFees) {
      const key = String(fee.student);
      const list = legacyByStudent.get(key) || [];
      list.push(fee);
      legacyByStudent.set(key, list);
    }

    const currentMonth = now.getMonth() + 1;
    const currentYear = now.getFullYear();
    const isDueByNow = (year, month) =>
      year < currentYear || (year === currentYear && month <= currentMonth);

    res.json({
      academicYear,
      month: currentMonth,
      year: currentYear,
      children: children.map((student) => {
        const structure = structureByStudent.get(String(student._id));
        const oneTimeTotal = sumItems(structure ? obligationItems(structure) : []);
        const oneTimePaid = paidByStudentPeriod.get(`${student._id}:one-time::`) || 0;
        const monthlyFee = recurringSchoolFee(structure);
        const billingStart = billingStartOf(structure, student);
        const monthlyDues = Array.from({ length: 12 }, (_, index) => {
          const month = (index + 3) % 12 + 1;
          const year = month < 4 ? academicYear + 1 : academicYear;
          if (!isBilledPeriod(billingStart, year, month)) return null;
          const paidAmount = paidByStudentPeriod.get(`${student._id}:monthly:${year}:${month}`) || 0;
          return { month, year, paidAmount, dueAmount: Math.max(0, monthlyFee - paidAmount) };
        }).filter(Boolean);
        const misc = miscSummary(miscByStudent.get(String(student._id)) || []);
        const currentMonthly = monthlyDues.find((item) => item.month === currentMonth && item.year === currentYear);
        const monthlyDueToDate = monthlyDues.filter((item) => isDueByNow(item.year, item.month));
        const dueTillCurrentMonth =
          Math.max(0, oneTimeTotal - oneTimePaid) +
          monthlyDueToDate.reduce((total, item) => total + item.dueAmount, 0) +
          misc.due;

        return {
          student,
          currentMonth: {
            totalFee: currentMonthly ? monthlyFee : 0,
            paidAmount: currentMonthly?.paidAmount || 0,
            dueAmount: currentMonthly?.dueAmount || 0,
          },
          dueTillCurrentMonth: roundMoney(dueTillCurrentMonth),
          advanceBalance: advanceByStudent.get(String(student._id)) || 0,
          monthlyFee,
          legacyFees: legacyByStudent.get(String(student._id)) || [],
        };
      }),
    });
  } catch (e) { next(e); }
});

r.get("/students", role("admin"), async (req, res, next) => {
  try {
    const parsedQuery = studentSearchSchema.safeParse(req.query);
    if (!parsedQuery.success) return res.status(400).json({ error: "Invalid student search" });
    const pagination = parsePagination(req, res);
    if (!pagination) return;
    const filter = {};
    if (parsedQuery.data.q) {
      const q = parsedQuery.data.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const matchingUsers = await User.find({ name: { $regex: q, $options: "i" } }).select("_id");
      filter.$or = [
        { admissionNo: { $regex: q, $options: "i" } },
        { rollNo: { $regex: q, $options: "i" } },
        { user: { $in: matchingUsers.map((match) => match._id) } },
      ];
    }
    const [students, total] = await Promise.all([
      Student.find(filter)
        .select("admissionNo rollNo section class user")
        .populate("user", "name")
        .populate("class", "name section")
        .sort({ admissionNo: 1, _id: 1 }).skip(pagination.skip).limit(pagination.limit),
      Student.countDocuments(filter),
    ]);
    setPaginationHeaders(res, { ...pagination, total });
    res.json(students);
  } catch (e) { next(e); }
});

r.get("/management/:studentId", role("admin"), async (req, res, next) => {
  try {
    const pagination = parsePagination(req, res);
    if (!pagination) return;
    if (!/^[a-f\d]{24}$/i.test(req.params.studentId)) return res.status(400).json({ error: "Invalid student id" });
    const student = await Student.findById(req.params.studentId).select("admissionNo rollNo section class user admissionDate")
      .populate("user", "name").populate("class", "name section");
    if (!student) return res.status(404).json({ error: "Student not found" });
    const [structure, paymentTotals, payments, paymentCount] = await Promise.all([
      FeeStructure.findOne({ student: student._id }).lean(),
      FeePayment.aggregate([
        { $match: { student: student._id } },
        { $group: {
          _id: { type: "$type", month: "$month", year: "$year" },
          paidAmount: { $sum: "$paidAmount" },
        } },
      ]),
      FeePayment.find({ student: student._id }).sort({ paidAt: -1, _id: -1 })
        .skip(pagination.skip).limit(pagination.limit).lean(),
      FeePayment.countDocuments({ student: student._id }),
    ]);
    const items = structure ? obligationItems(structure) : [];
    const monthlyPayments = paymentTotals.filter((item) => item._id.type === "monthly");
    const [miscFees, advanceByStudent] = await Promise.all([
      miscFeesWithBalance({ student: student._id }),
      advanceBalances([student._id]),
    ]);
    setPaginationHeaders(res, { ...pagination, total: paymentCount });
    res.json({
      student,
      structure,
      billingStart: structure ? billingStartOf(structure, student) : null,
      advanceBalance: advanceByStudent.get(String(student._id)) || 0,
      items,
      oneTimeTotal: sumItems(items),
      miscFees,
      miscSummary: miscSummary(miscFees),
      payments,
      paymentSummary: {
        oneTimePaid: paymentTotals.find((item) => item._id.type === "one-time")?.paidAmount || 0,
        monthlyPaid: monthlyPayments.reduce((total, item) => total + item.paidAmount, 0),
        monthlyPeriodCount: monthlyPayments.length,
        monthlyByPeriod: monthlyPayments.map((item) => ({
          month: item._id.month,
          year: item._id.year,
          paidAmount: item.paidAmount,
        })),
      },
    });
  } catch (e) { next(e); }
});

r.put("/structure/:studentId", role("admin"), validate(structureSchema), async (req, res, next) => {
  try {
    const student = await Student.findById(req.params.studentId);
    if (!student) return res.status(404).json({ error: "Student not found" });
    const payments = await FeePayment.find({ student: req.params.studentId }).select("type month year paidAmount");
    const monthlyPaidByPeriod = new Map();
    for (const payment of payments.filter((item) => item.type === "monthly")) {
      const key = `${payment.year}-${payment.month}`;
      monthlyPaidByPeriod.set(key, (monthlyPaidByPeriod.get(key) || 0) + payment.paidAmount);
    }
    const monthlyFee = req.body.schoolFee;
    if ([...monthlyPaidByPeriod.values()].some((paid) => monthlyFee < paid)) {
      return res.status(400).json({ error: "Monthly fee cannot be less than the amount already paid for a month" });
    }
    const { billingStart, ...fees } = req.body;
    const now = new Date();
    const update = { $set: { ...fees, monthlyFee, student: req.params.studentId } };
    if (billingStart) {
      const [startYear, startMonth] = billingStart.split("-").map(Number);
      update.$set.billingStart = new Date(startYear, startMonth - 1, 1);
    } else {
      update.$setOnInsert = { billingStart: new Date(now.getFullYear(), now.getMonth(), 1) };
    }
    const structure = await FeeStructure.findOneAndUpdate(
      { student: req.params.studentId },
      update,
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
    );
    res.json(structure);
  } catch (e) { next(e); }
});

r.post("/payments", role("admin"), validate(paymentSchema), async (req, res, next) => {
  try {
    const { student: studentId, type, month, year, remarks, useAdvance } = req.body;
    const cashReceived = roundMoney(req.body.paidAmount);
    const [student, structure] = await Promise.all([
      Student.findById(studentId).select("admissionDate"),
      FeeStructure.findOne({ student: studentId }),
    ]);
    if (!student) return res.status(404).json({ error: "Student not found" });

    // Money paid ahead with nothing specific due: keep it all as advance.
    if (type === "advance") {
      const payment = await FeePayment.create({
        student: studentId,
        type,
        totalFee: 0,
        paidAmount: 0,
        dueAmount: 0,
        advanceAdded: cashReceived,
        items: [{ name: "Advance deposit", amount: cashReceived }],
        receiptNo: newReceiptNo(),
        receivedBy: req.user.id,
        remarks,
      });
      const balances = await advanceBalances([student._id]);
      return res.status(201).json({ ...payment.toObject(), advanceBalance: balances.get(String(student._id)) || 0 });
    }

    let items;
    let totalFee;
    let miscFee = null;
    if (type === "misc") {
      miscFee = await MiscFee.findOne({ _id: req.body.miscFee, student: studentId });
      if (!miscFee) return res.status(404).json({ error: "Miscellaneous charge not found for this student" });
      items = [{ name: miscFeeLabel(miscFee), amount: miscFee.amount }];
      totalFee = miscFee.amount;
    } else {
      if (!structure) return res.status(400).json({ error: "Save a fee structure for this student first" });
      if (type === "monthly") {
        const start = billingStartOf(structure, student);
        if (!isBilledPeriod(start, year, month)) {
          return res.status(400).json({ error: `Monthly fees for this student start from ${monthNames[start.month - 1]} ${start.year}. Change "Monthly fee charged from" in the fee structure to bill earlier months.` });
        }
      }
      items = type === "one-time"
        ? obligationItems(structure)
        : [{ name: `School Fee - ${monthNames[month - 1]} ${year}`, amount: recurringSchoolFee(structure) }];
      totalFee = type === "one-time" ? sumItems(items) : recurringSchoolFee(structure);
    }
    if (!totalFee) return res.status(400).json({ error: "The fee amount must be greater than zero" });

    const paymentFilter = { student: studentId, type };
    if (type === "monthly") Object.assign(paymentFilter, { month, year });
    if (type === "misc") paymentFilter.miscFee = miscFee._id;
    const [existingPayments, balances] = await Promise.all([
      FeePayment.find(paymentFilter).select("paidAmount"),
      advanceBalances([student._id]),
    ]);
    const totalPaid = existingPayments.reduce((total, payment) => total + payment.paidAmount, 0);
    const dueAmount = Math.max(0, roundMoney(totalFee - totalPaid));
    if (dueAmount === 0) {
      return res.status(400).json({ error: "Nothing is due for this fee. To keep money for later, record it as an advance deposit." });
    }

    // Settle from the advance balance first (when asked), then from cash; extra cash becomes advance.
    const advanceAvailable = balances.get(String(student._id)) || 0;
    const advanceUsed = useAdvance ? Math.min(advanceAvailable, dueAmount) : 0;
    const cashApplied = Math.min(cashReceived, roundMoney(dueAmount - advanceUsed));
    const advanceAdded = roundMoney(cashReceived - cashApplied);
    const credited = roundMoney(advanceUsed + cashApplied);
    if (credited <= 0) return res.status(400).json({ error: "Enter the amount received" });

    const payment = await FeePayment.create({
      student: studentId,
      type,
      ...(type === "monthly" && { month, year }),
      ...(miscFee && { miscFee: miscFee._id }),
      totalFee,
      paidAmount: credited,
      dueAmount: roundMoney(dueAmount - credited),
      advanceUsed,
      advanceAdded,
      items,
      receiptNo: newReceiptNo(),
      receivedBy: req.user.id,
      remarks,
    });
    res.status(201).json({
      ...payment.toObject(),
      advanceBalance: roundMoney(advanceAvailable - advanceUsed + advanceAdded),
    });
  } catch (e) { next(e); }
});

r.get("/misc/:studentId", role("admin"), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.studentId)) return res.status(400).json({ error: "Invalid student id" });
    const miscFees = await miscFeesWithBalance({ student: req.params.studentId });
    res.json({ miscFees, summary: miscSummary(miscFees) });
  } catch (e) { next(e); }
});

r.post("/misc", role("admin"), validate(createMiscFeeSchema), async (req, res, next) => {
  try {
    const { student: studentId, collectNow, ...fields } = req.body;
    const student = await Student.findById(studentId).select("_id");
    if (!student) return res.status(404).json({ error: "Student not found" });
    const amount = roundMoney(fields.quantity * fields.unitPrice);
    if (collectNow > amount) return res.status(400).json({ error: `Amount collected cannot exceed the charge of ₹${amount}` });
    const miscFee = await MiscFee.create({
      ...fields,
      student: studentId,
      amount,
      chargedOn: fields.chargedOn || new Date(),
      createdBy: req.user.id,
    });
    let payment = null;
    if (collectNow > 0) {
      payment = await FeePayment.create({
        student: studentId,
        type: "misc",
        miscFee: miscFee._id,
        totalFee: amount,
        paidAmount: collectNow,
        dueAmount: roundMoney(amount - collectNow),
        items: [{ name: miscFeeLabel(miscFee), amount }],
        receiptNo: newReceiptNo(),
        receivedBy: req.user.id,
        remarks: fields.remarks,
      });
    }
    res.status(201).json({ miscFee, payment });
  } catch (e) { next(e); }
});

r.put("/misc/:id", role("admin"), validate(updateMiscFeeSchema), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid charge id" });
    const miscFee = await MiscFee.findById(req.params.id);
    if (!miscFee) return res.status(404).json({ error: "Miscellaneous charge not found" });
    const amount = roundMoney(req.body.quantity * req.body.unitPrice);
    const [paid] = await FeePayment.aggregate([
      { $match: { type: "misc", miscFee: miscFee._id } },
      { $group: { _id: null, paidAmount: { $sum: "$paidAmount" } } },
    ]);
    if (amount < (paid?.paidAmount || 0)) {
      return res.status(400).json({ error: `The charge cannot be less than the ₹${paid.paidAmount} already collected` });
    }
    Object.assign(miscFee, req.body, { amount, chargedOn: req.body.chargedOn || miscFee.chargedOn });
    if (!req.body.dueDate) miscFee.dueDate = undefined;
    await miscFee.save();
    res.json(miscFee);
  } catch (e) { next(e); }
});

r.delete("/misc/:id", role("admin"), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid charge id" });
    const miscFee = await MiscFee.findById(req.params.id);
    if (!miscFee) return res.status(404).json({ error: "Miscellaneous charge not found" });
    if (await FeePayment.exists({ type: "misc", miscFee: miscFee._id })) {
      return res.status(409).json({ error: "Payments are already recorded against this charge, so it cannot be deleted" });
    }
    await miscFee.deleteOne();
    res.json({ ok: true });
  } catch (e) { next(e); }
});

r.get("/report", role("admin"), reportRateLimit, async (req, res, next) => {
  try {
    const parsedQuery = feeReportQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) return res.status(400).json({ error: "Invalid fee report filters" });
    const pagination = parsePagination(req, res);
    if (!pagination) return;
    const { year, month: selectedMonth, q } = parsedQuery.data;
    const now = new Date();
    const academicYear = year || (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
    const allAcademicMonths = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3];
    const monthNumbers = selectedMonth
      ? [selectedMonth]
      : academicYear === (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1)
        ? allAcademicMonths.filter((month) => {
          const monthYear = month < 4 ? academicYear + 1 : academicYear;
          return monthYear < now.getFullYear() ||
            (monthYear === now.getFullYear() && month <= now.getMonth() + 1);
        })
        : allAcademicMonths;
    const students = await Student.find()
      .select("admissionNo rollNo class user admissionDate")
      .populate("user", "name")
      .populate("class", "name section")
      .lean();
    const structures = await FeeStructure.find().lean();
    const structureMap = new Map(structures.map((item) => [String(item.student), item]));
    const studentIds = students.map((student) => student._id);
    const [payments, advanceByStudent] = await Promise.all([
      FeePayment.find({ student: { $in: studentIds }, type: { $in: ["one-time", "monthly"] } }).lean(),
      advanceBalances(studentIds),
    ]);
    const sessionStart = new Date(academicYear, 3, 1);
    const sessionEnd = new Date(academicYear + 1, 3, 1);
    const miscFilter = {
      student: { $in: studentIds },
      chargedOn: { $gte: sessionStart, $lt: sessionEnd },
    };
    if (!selectedMonth && academicYear === (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1)) {
      miscFilter.chargedOn.$lt = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    }
    const miscFees = await miscFeesWithBalance(miscFilter);
    const miscByStudent = new Map();
    for (const fee of miscFees) {
      const chargedOn = new Date(fee.chargedOn);
      if (selectedMonth && chargedOn.getMonth() + 1 !== selectedMonth) continue;
      const list = miscByStudent.get(String(fee.student)) || [];
      list.push(fee);
      miscByStudent.set(String(fee.student), list);
    }
    const paymentStats = new Map();
    for (const payment of payments) {
      const key = `${payment.student}:${payment.type}:${payment.month || ""}:${payment.year || ""}`;
      const stats = paymentStats.get(key) || { paidAmount: 0, date: null };
      stats.paidAmount += payment.paidAmount;
      if (!stats.date || new Date(payment.paidAt) > new Date(stats.date)) stats.date = payment.paidAt;
      paymentStats.set(key, stats);
    }
    const rows = [];

    for (const student of students) {
      for (const fee of miscByStudent.get(String(student._id)) || []) {
        const chargedOn = new Date(fee.chargedOn);
        rows.push({
          student,
          type: "misc",
          title: miscFeeLabel(fee),
          month: chargedOn.getMonth() + 1,
          year: chargedOn.getFullYear(),
          totalFee: fee.amount,
          paidAmount: fee.paidAmount,
          dueAmount: fee.dueAmount,
          date: fee.lastPaidAt,
        });
      }
      const structure = structureMap.get(String(student._id));
      if (!structure) continue;
      const oneTime = paymentStats.get(`${student._id}:one-time::`);
      const oneTimeTotal = sumItems(obligationItems(structure));
      if (oneTimeTotal > 0) {
        const totalPaid = oneTime?.paidAmount || 0;
        rows.push({
          student,
          type: "one-time",
          month: null,
          year: null,
          totalFee: oneTimeTotal,
          paidAmount: totalPaid,
          dueAmount: Math.max(0, oneTimeTotal - totalPaid),
          date: oneTime?.date || null,
        });
      }

      const monthlyFee = recurringSchoolFee(structure);
      if (!monthlyFee) continue;
      const billingStart = billingStartOf(structure, student);
      for (const month of monthNumbers) {
        const year = month < 4 ? academicYear + 1 : academicYear;
        if (!isBilledPeriod(billingStart, year, month)) continue;
        const monthly = paymentStats.get(`${student._id}:monthly:${month}:${year}`);
        const totalPaid = monthly?.paidAmount || 0;
        rows.push({
          student,
          type: "monthly",
          month,
          year,
          totalFee: monthlyFee,
          paidAmount: totalPaid,
          dueAmount: Math.max(0, monthlyFee - totalPaid),
          date: monthly?.date || null,
        });
      }
    }

    const query = (q || "").toLowerCase();
    const filteredRows = query ? rows.filter((row) =>
      [row.student.user?.name, row.student.admissionNo, row.student.rollNo, row.student.class?.name]
        .some((value) => value?.toLowerCase().includes(query))
    ) : rows;
    for (const row of filteredRows) row.advanceBalance = advanceByStudent.get(String(row.student._id)) || 0;
    // Advance is held per student, so count each student once however many rows they have.
    const advanceStudents = new Set(filteredRows.map((row) => String(row.student._id)));
    const advanceTotal = roundMoney([...advanceStudents].reduce((total, id) => total + (advanceByStudent.get(id) || 0), 0));
    setPaginationHeaders(res, { ...pagination, total: filteredRows.length });
    res.json({
      rows: filteredRows.slice(pagination.skip, pagination.skip + pagination.limit),
      advanceTotal,
      totals: filteredRows.reduce((totals, row) => ({
        totalFee: totals.totalFee + row.totalFee,
        paidAmount: totals.paidAmount + row.paidAmount,
        dueAmount: totals.dueAmount + row.dueAmount,
      }), { totalFee: 0, paidAmount: 0, dueAmount: 0 }),
      // Pending amount already owed today (excludes monthly fees for months that have not started yet).
      dueToDate: roundMoney(filteredRows.reduce((total, row) => {
        if (row.type === "monthly") {
          const isFuture = row.year > now.getFullYear() || (row.year === now.getFullYear() && row.month > now.getMonth() + 1);
          if (isFuture) return total;
        }
        return total + row.dueAmount;
      }, 0)),
      months: monthNames,
    });
  } catch (e) { next(e); }
});

const schema = z.object({
  student: z.string().regex(/^[a-f\d]{24}$/i, "Invalid student"),
  title: z.string().trim().min(1).max(120),
  amount: z.coerce.number().nonnegative().max(1_000_000_000),
  dueDate: z.coerce.date().optional(),
  paidDate: z.coerce.date().optional(),
  status: z.enum(["pending", "paid", "partial"]).optional(),
  method: z.enum(["cash", "card", "bank", "upi"]).optional(),
  remarks: z.string().trim().max(500).optional(),
});

r.get("/", role("admin", "student", "parent"), async (req, res, next) => {
  try {
    const parsedQuery = legacyFeeQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) return res.status(400).json({ error: "Invalid fee filters" });
    const pagination = parsePagination(req, res);
    if (!pagination) return;
    const { student, status } = parsedQuery.data;
    const filter = {};
    if (student) {
      filter.student = new mongoose.Types.ObjectId(student);
    }
    if (status) filter.status = status;
    if (req.user.role === "student") {
      const studentRecord = await Student.findOne({ user: req.user.id }).select("_id");
      if (!studentRecord) return res.json([]);
      filter.student = studentRecord._id;
    } else if (req.user.role === "parent") {
      const children = await Student.find({ parentUser: req.user.id }).select("_id");
      filter.student = { $in: children.map((child) => child._id) };
    }
    const [fees, summary] = await Promise.all([
      Fee.find(filter).populate({
        path: "student",
        populate: { path: "user", select: "name" },
      }).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit),
      Fee.aggregate([{ $match: filter }, { $group: {
        _id: null,
        total: { $sum: 1 },
        amount: { $sum: "$amount" },
        pending: { $sum: { $cond: [{ $eq: ["$status", "paid"] }, 0, "$amount"] } },
      } }]),
    ]);
    const totals = summary[0] || { total: 0, amount: 0, pending: 0 };
    const total = totals.total;
    setPaginationHeaders(res, { ...pagination, total });
    res.set({ "X-Total-Amount": String(totals.amount), "X-Total-Pending": String(totals.pending) });
    res.json(fees);
  } catch (e) { next(e); }
});

r.post("/", role("admin"), validate(schema), async (req, res, next) => {
  try { res.status(201).json(await Fee.create(req.body)); } catch (e) { next(e); }
});

r.put("/:id", role("admin"), validate(schema), async (req, res, next) => {
  try {
    const fee = await Fee.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
    if (!fee) return res.status(404).json({ error: "Fee record not found" });
    res.json(fee);
  }
  catch (e) { next(e); }
});

r.delete("/:id", role("admin"), async (req, res, next) => {
  try { await Fee.findByIdAndDelete(req.params.id); res.json({ ok: true }); }
  catch (e) { next(e); }
});

export default r;
