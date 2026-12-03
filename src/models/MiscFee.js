import mongoose from "mongoose";

export const MISC_FEE_CATEGORIES = ["uniform", "tie", "belt", "idCard", "schoolDiary", "books", "stationery", "shoes", "trip", "event", "exam", "transport", "fine", "other"];

// A one-off charge added to a student's account during the session, outside the
// fixed fee structure (e.g. a uniform bought in September). Paid via FeePayment type "misc".
const miscFeeSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true, index: true },
    category: { type: String, enum: MISC_FEE_CATEGORIES, default: "other" },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    quantity: { type: Number, min: 1, max: 1000, default: 1 },
    unitPrice: { type: Number, min: 0, max: 1_000_000_000, required: true },
    amount: { type: Number, min: 0, max: 1_000_000_000, required: true },
    chargedOn: { type: Date, required: true, default: Date.now },
    dueDate: Date,
    remarks: { type: String, maxlength: 500 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

miscFeeSchema.index({ student: 1, chargedOn: -1 });

export default mongoose.model("MiscFee", miscFeeSchema);
