/**
 * Everything the parser knows about how Egyptian distributor invoices are
 * worded. Kept in one place so a new distributor can be added by editing data,
 * not code.
 */

/** Header label synonyms per field, Arabic and English. */
export const ROLE_LABELS = {
  idx: ['م', '#', 'ت', 'No'],
  name: ['اسم الصنف', 'الصنف', 'البيان', 'اسم الدواء', 'المنتج', 'اسم المنتج',
         'Item', 'Description', 'Product', 'Name', 'Item Name'],
  code: ['الكود', 'كود', 'كود الصنف', 'رقم الصنف', 'الكود الصنف', 'كود المنتج',
         'Code', 'Item Code', 'Product Code'],
  qty: ['الكمية', 'كمية', 'العدد', 'عدد', 'الكمية المطلوبة', 'Qty', 'Quantity'],
  unit: ['الوحدة', 'وحدة', 'وحدة الصرف', 'الوحده', 'Unit', 'UOM'],
  price: ['السعر', 'سعر', 'سعر الوحدة', 'سعر الفاتورة', 'Price', 'Unit Price', 'Rate'],
  discount: ['الخصم', 'خصم', 'الخصم %', 'خصم%', 'نسبة الخصم', 'Disc', 'Discount'],
  bonus: ['البونص', 'بونص', 'هدية', 'هدايا', 'مجاني', 'الهدايا', 'Bonus', 'Free', 'Free Qty'],
  batch: ['التشغيلة', 'تشغيلة', 'رقم التشغيلة', 'الباتش', 'اللوط', 'رقم الدفعة',
          'Batch', 'Lot', 'Lot No', 'Batch No'],
  expiry: ['الصلاحية', 'صلاحية', 'تاريخ الانتهاء', 'الانتهاء', 'تاريخ الصلاحية',
           'Exp', 'Expiry', 'Expiry Date', 'Exp Date'],
  net: ['صافي', 'الصافي', 'صافي السعر', 'Net'],
  total: ['الإجمالي', 'اجمالي', 'الاجمالي', 'إجمالي', 'القيمة', 'قيمة', 'المجموع',
          'Total', 'Amount', 'Value', 'Net'],
};

/** Labels that mark the end of the line-item table. */
export const TOTALS_WORDS = ['الإجمالي', 'اجمالي', 'الاجمالي', 'إجمالي', 'الصافي', 'صافي',
  'المجموع', 'الخصم', 'خصم', 'ضريبة', 'Total', 'Net', 'Subtotal', 'VAT'];

/** Dosage-form vocabulary; the unit field is derived from the product name. */
export const UNIT_FORMS = [
  'قرص', 'اقراص', 'أقراص', 'كبسول', 'كبسولة', 'كبسولات', 'امبول', 'أمبول', 'امبولات',
  'فيال', 'فيالة', 'فيالز', 'كريم', 'مرهم', 'قطرة', 'قطرات', 'بخاخ', 'شربة', 'شراب',
  'لبوس', 'لبوسة', 'محلول', 'اكياس', 'أكياس', 'كيس', 'جل', 'سبراي', 'لوشن',
  'بخاخة', 'امبولة', 'أنبوب', 'انبوب', 'زجاجة', 'زجاجه', 'شريط', 'علبة', 'علبه',
];

/** Invoice boilerplate, used to detect mirrored OCR output. */
export const BOILERPLATE = [
  'شركة', 'صيدلية', 'السادة', 'فاتورة', 'مبيعات', 'شارع', 'القاهرة', 'الجيزة',
  'الإسكندرية', 'رقم', 'تاريخ', 'صفحة', 'من', 'إلى', 'الإجمالي', 'الصافي',
  'الخصم', 'توقيع', 'المستلم', 'البضاعة', 'المباعة', 'تم', 'البيع', 'بموجب',
  'هذه', 'الفاتورة', 'لا', 'ترد', 'ولا', 'تستبدل', 'بعد', 'أيام', 'الاسم',
  'العنوان', 'التليفون', 'الموبايل', 'السجل', 'التجاري', 'الضريبي', 'مندوب',
  'المخزن', 'الفرع', 'كود', 'اسم', 'كمية', 'سعر', 'صلاحية', 'تشغيلة', 'بونص',
  'وحدة', 'الوحدة', 'ضريبة', 'قيمة', 'عدد',
];

export const ALL_LABELS = Object.values(ROLE_LABELS).flat();

export const REVIEW_THRESHOLD = 0.75;
