/**
 * The shipping paperwork of an export document: packing lists, item
 * summaries, export invoices, purchase bills, delivery challan, VGM, draft
 * B/L, e-invoice details, bank and buyer letters. Same house layout as the
 * other documents (document-layout.js).
 *
 * Everything printed comes from the export document, its purchase order and
 * the masters. The only sums are totals, a CIF / CFR total (item prices are
 * FOB; freight and insurance are the amounts entered on the export document)
 * and INR values at the exchange rate entered there. Tax is never calculated.
 *
 * Anything a document needs but the shipment does not have yet is listed on
 * the document itself, under an INCOMPLETE banner, instead of being guessed.
 */
import { pool } from '../config/database.js';
import { renderDocument, loadLetterhead } from './document-layout.js';
import { buyerParty, day } from './operational-documents.js';
import { amountInWords } from '../utils/amount-words.js';
import { exportDocumentRepository } from '../modules/export-document/export-document.repository.js';
import { RECEIVED_CONDITION } from '../modules/inward-entry/inward-entry.repository.js';

const has = (v) => v !== null && v !== undefined && String(v).trim() !== '';
const BLANK = '____________________'; // filled in by hand: the ERP does not hold it
const cents = (v) => Math.round(Number(v || 0) * 100);

// Rupees in lakh / crore grouping, other currencies in thousands.
const grouped = (v, currency, places) => Number(v).toLocaleString(currency === 'INR' ? 'en-IN' : 'en-US', { minimumFractionDigits: places, maximumFractionDigits: places });
const money = (v, currency) => grouped(v || 0, currency, 2);
const count = (v) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 3 });
const kg = (v) => (has(v) ? `${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 3 })} kg` : null);

/** "100 PCS, 20 KGS" */
const byUnit = (rows) => {
  const totals = new Map();
  for (const r of rows) totals.set(r.unit || 'PCS', (totals.get(r.unit || 'PCS') || 0) + Number(r.qty || 0));
  return [...totals].map(([unit, n]) => `${count(n)} ${unit}`).join(', ');
};

/** The exchange rate as a number: "83.25", "Rs. 83.25" or "INR 83.25"; null for anything less clear. */
export const parseRate = (text) => {
  const m = /^\s*(?:INR|Rs\.?|₹)?\s*(\d+(?:\.\d+)?)\s*$/i.exec(String(text ?? ''));
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
};

// Incoterms whose price includes freight / insurance on top of FOB.
const WITH_FREIGHT = ['CFR', 'CNF', 'CPT', 'CIF', 'CIP', 'DAP', 'DPU', 'DDP'];
const WITH_INSURANCE = ['CIF', 'CIP'];

const uniq = (list) => [...new Set(list.filter(has))];

/** Carton numbers with runs shortened: 1, 2, 3, 7, A1 → "1-3, 7, A1". */
export const cartonRange = (numbers) => {
  const runs = [];
  for (const no of uniq(numbers)) {
    const last = runs.at(-1);
    if (last && /^[1-9]\d*$/.test(no) && /^[1-9]\d*$/.test(last.to) && Number(no) === Number(last.to) + 1) last.to = String(no);
    else runs.push({ from: String(no), to: String(no) });
  }
  return runs.map((run) => (run.from === run.to ? run.from : `${run.from}-${run.to}`)).join(', ');
};

/** Everything the documents print, loaded once. */
const loadShipment = async (id) => {
  const doc = await exportDocumentRepository.findById(id);
  if (!doc) return null;
  const orderItemIds = doc.items.map((i) => i.order_confirmation_item_id).filter(Boolean);
  const productIds = uniq(doc.items.map((i) => i.product_id));

  const [letterhead, buyer, [[order]], [[incoterm]], [products], [lines], [others]] = await Promise.all([
    loadLetterhead(doc.company_id),
    buyerParty(doc.buyer_id, 'Buyer'),
    pool.query(`
      SELECT oc.oc_num, oc.oc_date, oc.buyer_ref, oc.payment_terms,
             b.contact_person, b.email, b.bank_name, b.swift_code
      FROM order_confirmations oc JOIN buyers b ON b.id = ? WHERE oc.id = ?`, [doc.buyer_id, doc.order_confirmation_id]),
    pool.query('SELECT code FROM incoterms WHERE id = ?', [doc.incoterm_id]),
    productIds.length ? pool.query(`
      SELECT p.id, p.name, p.name_on_export_document, p.hsn_code, p.drawback_sr_no, pb.code AS price_band
      FROM products p LEFT JOIN price_bands pb ON pb.id = p.price_band_id WHERE p.id IN (?)`, [productIds]) : [[]],
    // Supplier side of each order line: its purchase order lines and what was received on them.
    orderItemIds.length ? pool.query(`
      SELECT poi.order_confirmation_item_id, poi.cost_price, COALESCE(poi.ordered_quantity, poi.qty) AS ordered, po.po_num,
             s.id AS supplier_id, COALESCE(s.name_on_bill, s.company_name) AS supplier_name, s.gst_number,
             SUM(CASE WHEN ${RECEIVED_CONDITION} THEN COALESCE(iei.received_quantity, iei.received_qty) END) AS received,
             GROUP_CONCAT(DISTINCT CASE WHEN ${RECEIVED_CONDITION} AND ie.challan_no <> '' THEN
               CONCAT(ie.challan_no, IF(ie.challan_date IS NULL, '', CONCAT(' (', DATE_FORMAT(ie.challan_date, '%d-%m-%Y'), ')'))) END SEPARATOR ', ') AS bills
      FROM purchase_order_items poi
      JOIN purchase_orders po ON po.id = poi.purchase_order_id AND po.deleted_at IS NULL AND po.status <> 'cancelled'
      JOIN suppliers s ON s.id = po.supplier_id
      LEFT JOIN inward_entry_items iei ON iei.purchase_order_item_id = poi.id
      LEFT JOIN inward_entries ie ON ie.id = iei.inward_entry_id
      WHERE poi.order_confirmation_item_id IN (?)
      GROUP BY poi.id, po.id, s.id ORDER BY poi.id`, [orderItemIds]) : [[]],
    orderItemIds.length ? pool.query(`
      SELECT edi.order_confirmation_item_id, SUM(edi.qty) AS qty
      FROM export_document_items edi JOIN export_documents ed ON ed.id = edi.export_document_id AND ed.deleted_at IS NULL
      WHERE edi.order_confirmation_item_id IN (?) AND ed.id <> ? GROUP BY edi.order_confirmation_item_id`, [orderItemIds, doc.id]) : [[]],
  ]);

  const productById = Object.fromEntries(products.map((p) => [p.id, p]));
  const items = doc.items.map((item) => {
    const p = productById[item.product_id] || {};
    const poLines = lines.filter((l) => l.order_confirmation_item_id === item.order_confirmation_item_id);
    return {
      ...item,
      name: p.name_on_export_document || p.name || item.description || item.design_no || 'Goods',
      hsn: p.hsn_code,
      drawback: p.drawback_sr_no,
      band: p.price_band,
      poLines,
      suppliers: uniq(poLines.map((l) => l.supplier_name)).join(', '),
      supplierGstin: uniq(poLines.map((l) => l.gst_number)).join(', '),
      poNums: uniq(poLines.map((l) => l.po_num)).join(', '),
      bills: uniq(poLines.map((l) => l.bills)).join(', '),
      cost: poLines.find((l) => has(l.cost_price))?.cost_price ?? null,
      // What the supplier billed: received goods, or the ordered quantity when nothing passed through a GRN.
      purchased: poLines.reduce((sum, l) => sum + Number(l.received ?? l.ordered), 0),
      shippedBefore: Number(others.find((o) => o.order_confirmation_item_id === item.order_confirmation_item_id)?.qty || 0),
      detail: [
        item.design_no && `Design: ${item.design_no}`,
        item.description && item.description !== p.name ? item.description : null,
        (item.colours || []).map((c) => `${c.colour ? `${c.colour}: ` : ''}${(c.sizes || []).map((s) => `${s.size ? `${s.size} x ` : ''}${s.qty}`).join(', ')}`).filter(has).join('; '),
      ].filter(has).join('  |  '),
    };
  });
  const itemById = Object.fromEntries(items.map((i) => [i.id, i]));

  // A carton line is tied to its item; with a single item in the shipment there is nothing else it can be.
  const cartons = doc.cartons.map((c) => ({
    ...c,
    lines: c.lines.map((l) => ({ ...l, item: itemById[l.export_document_item_id] || (items.length === 1 ? items[0] : null) })),
  }));
  for (const item of items) item.cartonNos = cartonRange(cartons.filter((c) => c.lines.some((l) => l.item === item)).map((c) => c.carton_no));

  const allWeighed = (field) => (cartons.length && cartons.every((c) => has(c[field])) ? cartons.reduce((s, c) => s + Number(c[field]), 0) : null);
  const recorded = (code) => doc.checklists.find((c) => c.checklist_type_code === code) || {};
  const currency = doc.currency_code || '';
  const term = incoterm?.code || null;
  const goods = items.reduce((sum, i) => sum + cents(i.amount), 0) / 100;
  const freight = WITH_FREIGHT.includes(term) ? doc.freight_amount : null;
  const insurance = WITH_INSURANCE.includes(term) || (WITH_FREIGHT.includes(term) && has(doc.insurance_amount)) ? doc.insurance_amount : null;
  const country = buyer?.lines[3] || null;
  const consignee = has(doc.consignee_name)
    ? { title: 'Consignee', lines: [doc.consignee_name, doc.consignee_address] }
    : { ...buyer, title: 'Consignee' };
  const { company, settings } = letterhead;

  return {
    doc, letterhead, items, cartons, order: order || {}, currency, term, goods, freight, insurance,
    total: (cents(goods) + cents(freight) + cents(insurance)) / 100,
    rate: currency === 'INR' ? 1 : parseRate(doc.ex_rate),
    buyer, consignee, country,
    notify: has(doc.notify_party_name) ? { title: 'Notify party', lines: [doc.notify_party_name, doc.notify_party_address] } : { title: 'Notify party', lines: ['Same as consignee'] },
    exporter: { title: 'Exporter / shipper', lines: [company.name, company.address, company.gstin && `GSTIN: ${company.gstin}`, settings.iec_code && `IEC: ${settings.iec_code}`] },
    buyerRef: [doc.buyer_ref_no || order?.buyer_ref, day(doc.buyer_ref_date)].filter(has).join(' / '),
    destination: doc.final_destination || doc.port_of_discharge_name,
    packages: doc.total_cartons ?? (cartons.length || null),
    kind: doc.package_kind || 'CARTONS',
    gross: doc.gross_weight ?? allWeighed('gross_weight'),
    net: doc.net_weight ?? allWeighed('net_weight'),
    cartonGross: allWeighed('gross_weight'),
    container: recorded('container_seal_numbers').reference_no,
    irn: recorded('e_invoice').reference_no,
    irnRemarks: recorded('e_invoice').remarks,
  };
};

// ---------------- what a document needs ----------------

/** name → [is it there?, what to enter]. Each document lists the names it depends on. */
const NEEDS = {
  invoice_no: (s) => [s.doc.invoice_no, 'Invoice no.'],
  invoice_date: (s) => [s.doc.invoice_date, 'Invoice date'],
  iec: (s) => [s.letterhead.settings.iec_code, 'IEC code (company letterhead settings)'],
  gstin: (s) => [s.letterhead.company.gstin, 'Company GSTIN (company settings)'],
  bank: (s) => [s.letterhead.settings.bank_name && s.letterhead.settings.bank_account_number, 'Bank details (company letterhead settings)'],
  incoterm: (s) => [s.term, 'Incoterm'],
  pol: (s) => [s.doc.port_of_loading_name, 'Port of loading'],
  pod: (s) => [s.doc.port_of_discharge_name, 'Port of discharge'],
  destination: (s) => [s.destination, 'Final destination'],
  hsn: (s) => [s.items.every((i) => has(i.hsn)), 'HSN code on every product'],
  price: (s) => [s.items.every((i) => Number(i.price) > 0), 'Selling price on every item'],
  freight: (s) => [!WITH_FREIGHT.includes(s.term) || has(s.doc.freight_amount), `Freight amount (incoterm ${s.term})`],
  insurance: (s) => [!WITH_INSURANCE.includes(s.term) || has(s.doc.insurance_amount), `Insurance amount (incoterm ${s.term})`],
  rate: (s) => [s.rate, 'Exchange rate as a plain number, e.g. 83.25'],
  packages: (s) => [s.packages, 'Total cartons'],
  cartons: (s) => [s.cartons.length, 'Cartons and what each one holds'],
  carton_items: (s) => [s.cartons.every((c) => c.lines.every((l) => l.item)), 'Shipment item on every carton line'],
  gross: (s) => [s.gross, 'Gross weight'],
  net: (s) => [s.net, 'Net weight'],
  weights_agree: (s) => [!has(s.doc.gross_weight) || s.cartonGross === null || Math.abs(s.cartonGross - Number(s.doc.gross_weight)) < 0.001, `Gross weight: the shipment says ${kg(s.doc.gross_weight)}, its cartons add up to ${kg(s.cartonGross)}`],
  cartons_agree: (s) => [!has(s.doc.total_cartons) || !s.cartons.length || s.cartons.length === Number(s.doc.total_cartons), `Cartons: the shipment says ${s.doc.total_cartons}, ${s.cartons.length} are recorded`],
  packed: (s) => {
    const packedOf = (item) => s.cartons.flatMap((c) => c.lines).filter((l) => l.item === item).reduce((sum, l) => sum + Number(l.qty), 0);
    // Lines not tied to an item are reported on their own; until then the quantities cannot be compared.
    const off = s.cartons.length && s.cartons.every((c) => c.lines.every((l) => l.item)) ? s.items.filter((i) => Math.abs(packedOf(i) - Number(i.qty)) > 0.0005) : [];
    return [off.length === 0, `Quantities in cartons: ${off.map((i) => `${i.name} ${count(packedOf(i))} packed, ${count(i.qty)} shipped`).join('; ')}`];
  },
  marks: (s) => [s.doc.marks_and_numbers, 'Marks & nos.'],
  measurement: (s) => [s.doc.total_measurement, 'Measurement (CBM)'],
  vessel: (s) => [s.doc.vessel_flight_no, 'Vessel / flight no.'],
  bl_no: (s) => [s.doc.bl_no, 'B/L no.'],
  goods_description: (s) => [s.doc.goods_description, 'Goods description'],
  booking: (s) => [s.doc.booking_no, 'Booking no.'],
  container: (s) => [s.container, 'Container & seal numbers (Checklist tab)'],
  forwarder: (s) => [s.doc.forwarder_name, 'Forwarder / CHA name'],
  vehicle: (s) => [s.doc.vehicle_no, 'Vehicle no.'],
  payment_terms: (s) => [s.order.payment_terms, 'Payment terms (purchase order)'],
  suppliers: (s) => [s.items.every((i) => has(i.suppliers)), 'Supplier of every item (no purchase order line found)'],
  bills: (s) => [s.items.every((i) => has(i.bills)), "Supplier's bill / challan no. (goods receipt)"],
  addresses: (s) => [has(s.letterhead.company.address) && has(s.consignee.lines?.[1]), 'Address of our company and of the consignee'],
};

const missingFor = (s, needs) => needs.map((n) => NEEDS[n](s)).filter(([ok]) => !ok).map(([, label]) => label);

/** Renders one document, or several parts of it (a bill of exchange has two), with its INCOMPLETE banner when something is missing. */
const build = (s, needs, ...docs) => {
  const missing = missingFor(s, needs);
  const pages = docs.map((d) => ({
    letterhead: s.letterhead,
    number: s.doc.invoice_no || s.doc.doc_num,
    ...d,
    mark: [d.mark, missing.length && 'INCOMPLETE - NOT FOR SUBMISSION'].filter(Boolean).join('  |  ') || null,
    sections: [
      missing.length && { title: 'To complete before this document is used', text: missing.map((m) => `- ${m}`).join('\n') },
      ...(d.sections || []),
    ].filter(Boolean),
    signatures: d.signatures || [{ label: s.letterhead.settings.signatory_designation || 'Authorised Signatory', name: s.letterhead.settings.signatory_name, forCompany: true }],
  }));
  return { missing, buffer: renderDocument(...pages) };
};

// ---------------- shared pieces ----------------

const col = (label, width, align) => ({ label, width, align });
const R = 'right';
const invoiceFacts = (s) => [['Invoice no.', s.doc.invoice_no], ['Invoice date', day(s.doc.invoice_date)], ['Shipment', s.doc.doc_num], ['Buyer reference', s.buyerRef]];
// Our purchase order goes on internal documents only: buyers, banks and customs never see it.
const internalFacts = (s) => [...invoiceFacts(s), ['Purchase order', s.order.oc_num], ['Buyer', s.buyer?.lines[0]]];
const routeFacts = (s) => [
  ['Pre-carriage by', s.doc.pre_carriage_by], ['Place of receipt', s.doc.place_of_receipt], ['Vessel / flight no.', [s.doc.vessel_flight_no, s.doc.voyage_no].filter(has).join(' / ')],
  ['Port of loading', s.doc.port_of_loading_name], ['Port of discharge', s.doc.port_of_discharge_name], ['Final destination', s.destination],
  ['Country of origin', s.doc.country_of_origin], ['Country of destination', s.country],
];
const packageFacts = (s) => [['Packages', has(s.packages) ? `${s.packages} ${s.kind}` : null], ['Net weight', kg(s.net)], ['Gross weight', kg(s.gross)], ['Measurement', has(s.doc.total_measurement) ? `${Number(s.doc.total_measurement)} CBM` : null]];
const marks = (s) => ({ title: 'Marks & nos.', text: s.doc.marks_and_numbers });

const cartonRows = (s, { supplier = false } = {}) => s.cartons.flatMap((c) => {
  const weights = [has(c.net_weight) ? count(c.net_weight) : '', has(c.gross_weight) ? count(c.gross_weight) : '', c.dimensions];
  const lines = c.lines.length ? c.lines : [{ description: 'Contents not recorded', qty: null }];
  return lines.map((l, i) => ({
    cells: [i === 0 ? c.carton_no : '', l.description, ...(supplier ? [l.item?.suppliers || '-'] : []), l.qty === null ? '' : count(l.qty), l.unit, ...(i === 0 ? weights : ['', '', ''])],
  }));
});
const cartonColumns = (supplier) => [col('Carton', 0.8), col('Description', supplier ? 2.4 : 3.4), ...(supplier ? [col('Supplier', 1.8)] : []), col('Qty', 0.7, R), col('Unit', 0.6), col('Net kg', 0.7, R), col('Gross kg', 0.8, R), col('Dimensions', 1.1)];
const cartonTotals = (s) => [['Total packages', has(s.packages) ? `${s.packages} ${s.kind}` : null], ['Total packed', byUnit(s.cartons.flatMap((c) => c.lines))], ['Net weight', kg(s.net)], ['Gross weight', kg(s.gross), { strong: true }]];

/** Priced lines in the invoice currency. */
const pricedTable = (s, { hsn = true } = {}) => ({
  columns: [col('#', 0.35, 'center'), col('Description of goods', 3), ...(hsn ? [col('HSN', 0.9)] : []), col('Qty', 0.8, R), col('Unit', 0.6), col(`Rate (${s.currency})`, 1, R), col(`Amount (${s.currency})`, 1.2, R)],
  rows: s.items.map((i, n) => ({
    cells: [n + 1, i.name, ...(hsn ? [i.hsn] : []), count(i.qty), i.unit, money(i.price, s.currency), money(i.amount, s.currency)],
    sub: i.detail,
  })),
});
const valueTotals = (s) => {
  if (!has(s.freight) && !has(s.insurance)) return [[`Total ${s.term || ''} (${s.currency})`.replace('  ', ' '), money(s.goods, s.currency), { strong: true }]];
  return [
    [`FOB value (${s.currency})`, money(s.goods, s.currency)],
    has(s.freight) && ['Freight', money(s.freight, s.currency)],
    has(s.insurance) && ['Insurance', money(s.insurance, s.currency)],
    [`Total ${s.term} (${s.currency})`, money(s.total, s.currency), { strong: true }],
  ].filter(Boolean);
};
const words = (s) => amountInWords(s.total, s.currency || 'INR');
/** A line's value in rupees at the shipment's exchange rate; '' without a usable rate. */
const inr = (s, v) => (s.rate ? Math.round(cents(v) * s.rate) / 100 : null);
const inrText = (v) => (v === null ? '' : money(v, 'INR'));

const DECLARATION = 'We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.';

// ---------------- documents ----------------

const packingList = {
  'for-our-record-with-supplier': (s) => build(s, ['suppliers', 'cartons', 'carton_items', 'packed', 'cartons_agree', 'weights_agree'], {
    title: 'PACKING LIST - OUR RECORD',
    mark: 'INTERNAL - SHOWS SUPPLIERS',
    facts: [...internalFacts(s), ...packageFacts(s)],
    table: s.cartons.length
      ? { columns: cartonColumns(true), rows: cartonRows(s, { supplier: true }) }
      : {
        columns: [col('#', 0.35, 'center'), col('Item', 2.6), col('Supplier', 2), col('PO', 1.4), col('Qty', 0.7, R), col('Unit', 0.6)],
        rows: s.items.map((i, n) => ({ cells: [n + 1, i.name, i.suppliers, i.poNums, count(i.qty), i.unit], sub: i.detail })),
      },
    totals: s.cartons.length ? cartonTotals(s) : [['Total', byUnit(s.items), { strong: true }]],
    sections: [marks(s)],
  }),
  'without-supplier-for-carton': (s) => build(s, ['cartons', 'packed', 'cartons_agree', 'weights_agree'], {
    title: 'PACKING LIST',
    parties: [s.consignee],
    facts: [...invoiceFacts(s), ['Final destination', s.destination], ...packageFacts(s)],
    table: { columns: cartonColumns(false), rows: cartonRows(s), emptyText: 'No cartons recorded' },
    totals: cartonTotals(s),
    sections: [marks(s)],
  }),
  'for-export-documentation': (s) => build(s, ['invoice_no', 'invoice_date', 'addresses', 'iec', 'pol', 'pod', 'destination', 'packages', 'cartons', 'packed', 'net', 'gross', 'marks', 'cartons_agree', 'weights_agree'], {
    title: 'PACKING LIST',
    parties: [s.exporter, s.consignee, ...(has(s.doc.consignee_name) ? [s.buyer] : [])],
    facts: [...invoiceFacts(s), ["Exporter's ref.", s.doc.exporter_ref], ['Other reference', s.doc.other_reference], ...routeFacts(s), ...packageFacts(s)],
    table: { columns: cartonColumns(false), rows: cartonRows(s), emptyText: 'No cartons recorded' },
    totals: cartonTotals(s),
    sections: [marks(s), { title: 'Goods', text: s.doc.goods_description }],
  }),
};

const summaryColumns = (s) => [col('#', 0.35, 'center'), col('Item', 2.6), col('HSN', 0.9), col('Qty', 0.8, R), col('Unit', 0.6), col(`Rate (${s.currency})`, 1, R), col(`Amount (${s.currency})`, 1.2, R)];
/** Item lines under group headings, each group closed by its own total. */
const groupedSummary = (s, title, needs, keyOf) => {
  const groups = new Map();
  for (const item of s.items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const rows = [...groups].sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, list]) => [
    { cells: ['', key.toUpperCase()] },
    ...list.map((i, n) => ({ cells: [n + 1, i.name, i.hsn, count(i.qty), i.unit, money(i.price, s.currency), money(i.amount, s.currency)], sub: i.detail })),
    { cells: ['', `Total: ${key}`, '', byUnit(list), '', '', money(list.reduce((sum, i) => sum + cents(i.amount), 0) / 100, s.currency)] },
  ]);
  return build(s, needs, {
    title, facts: internalFacts(s), table: { columns: summaryColumns(s).map((c) => (c.label === 'Qty' ? { ...c, width: 1.1 } : c)), rows },
    totals: [['Total quantity', byUnit(s.items)], [`Total (${s.currency})`, money(s.goods, s.currency), { strong: true }]], signatures: [],
  });
};
const itemSummary = {
  'raw-data': (s) => build(s, ['price', 'hsn'], {
    title: 'ITEM SUMMARY',
    facts: internalFacts(s),
    table: {
      columns: [col('#', 0.3, 'center'), col('Design', 1.1), col('Item', 1.8), col('HSN', 0.9), col('Colour', 0.9), col('Size', 0.6), col('Qty', 0.7, R), col('Unit', 0.6), col(`Rate (${s.currency})`, 0.9, R), col(`Amount (${s.currency})`, 1.1, R)],
      rows: s.items.flatMap((i, n) => {
        const sizes = (i.colours || []).flatMap((c) => (c.sizes || []).map((z) => ({ colour: c.colour, size: z.size, qty: z.qty }))).filter((z) => Number(z.qty) > 0);
        const splits = sizes.length ? sizes : [{ qty: i.qty }];
        return splits.map((z, k) => ({ cells: [k === 0 ? n + 1 : '', i.design_no, i.name, i.hsn, z.colour, z.size, count(z.qty), i.unit, money(i.price, s.currency), money(Number(z.qty) * Number(i.price), s.currency)] }));
      }),
    },
    totals: [['Total quantity', byUnit(s.items)], [`Total (${s.currency})`, money(s.goods, s.currency), { strong: true }]],
    signatures: [],
  }),
  'split-by-description-price-band-aa-ab': (s) => groupedSummary(s, 'ITEM SUMMARY - BY DESCRIPTION & PRICE BAND', ['price'], (i) => `${i.name} - ${i.band ? `band ${i.band}` : 'no price band'}`),
  'supplier-wise-split': (s) => groupedSummary(s, 'ITEM SUMMARY - BY SUPPLIER', ['price', 'suppliers'], (i) => i.suppliers || 'Supplier not found'),
};

const INVOICE_NEEDS = ['invoice_no', 'invoice_date', 'incoterm', 'price', 'freight', 'insurance'];
const exportInvoice = {
  'for-customs': (s) => build(s, [...INVOICE_NEEDS, 'addresses', 'iec', 'gstin', 'hsn', 'pol', 'pod', 'destination', 'packages', 'net', 'gross', 'marks', 'rate', 'weights_agree', 'cartons_agree'], {
    title: 'EXPORT INVOICE',
    parties: [s.exporter, s.consignee, ...(has(s.doc.consignee_name) ? [s.buyer] : [])],
    facts: [...invoiceFacts(s), ["Exporter's ref.", s.doc.exporter_ref], ['Other reference', s.doc.other_reference], ['Terms of delivery', s.doc.incoterm_name], ['Terms of payment', s.order.payment_terms], ...routeFacts(s), ...packageFacts(s), ['Exchange rate', s.rate && s.currency !== 'INR' ? `1 ${s.currency} = Rs. ${s.rate}` : null]],
    table: pricedTable(s),
    totals: [...valueTotals(s), s.rate && s.currency !== 'INR' && ['FOB value (INR)', inrText(inr(s, s.goods))]].filter(Boolean),
    amountInWords: words(s),
    sections: [
      marks(s),
      { title: 'Drawback', text: s.items.filter((i) => has(i.drawback)).map((i) => `${i.name}: Sr. no. ${i.drawback}`).join('\n') },
      { title: 'Declaration', text: DECLARATION },
    ],
  }),
  'for-buyer': (s) => build(s, [...INVOICE_NEEDS, 'bank'], {
    title: 'COMMERCIAL INVOICE',
    parties: [s.consignee, ...(has(s.doc.consignee_name) ? [s.buyer] : [])],
    facts: [...invoiceFacts(s), ['Terms of delivery', s.doc.incoterm_name], ['Terms of payment', s.order.payment_terms], ...routeFacts(s), ...packageFacts(s)],
    table: pricedTable(s),
    totals: valueTotals(s),
    amountInWords: words(s),
    bank: true,
    sections: [marks(s), { title: 'Declaration', text: DECLARATION }],
  }),
  'for-bank': (s) => build(s, [...INVOICE_NEEDS, 'bank', 'payment_terms', 'bl_no', 'iec'], {
    title: 'EXPORT INVOICE - BANK COPY',
    parties: [s.exporter, s.consignee, ...(has(s.doc.consignee_name) ? [s.buyer] : [])],
    facts: [...invoiceFacts(s), ['Terms of delivery', s.doc.incoterm_name], ['Terms of payment', s.order.payment_terms], ['B/L no.', s.doc.bl_no], ['B/L date', day(s.doc.bl_date_of_issue)], ["Buyer's bank", s.order.bank_name], ["Buyer's bank SWIFT", s.order.swift_code], ...routeFacts(s)],
    table: pricedTable(s),
    totals: valueTotals(s),
    amountInWords: words(s),
    bank: true,
    sections: [{ title: 'Declaration', text: DECLARATION }],
  }),
  'for-e-way-bill': (s) => {
    const values = s.items.map((i) => inr(s, i.amount));
    return build(s, ['invoice_no', 'invoice_date', 'gstin', 'hsn', 'price', 'rate', 'pol', 'vehicle'], {
      title: 'EXPORT INVOICE - E-WAY BILL COPY',
      parties: [s.exporter, s.consignee, { title: 'Transport', lines: [s.doc.forwarder_name || 'Transporter: -', s.doc.forwarder_address, s.doc.vehicle_no && `Vehicle: ${s.doc.vehicle_no}`] }],
      facts: [...invoiceFacts(s), ['Supply', 'Outward - export'], ['Goods moved to', s.doc.port_of_loading_name], ['Exchange rate', s.rate && s.currency !== 'INR' ? `1 ${s.currency} = Rs. ${s.rate}` : null], ...packageFacts(s)],
      table: {
        columns: [col('#', 0.35, 'center'), col('Description of goods', 3), col('HSN', 0.9), col('Qty', 0.8, R), col('Unit', 0.6), col(`Value (${s.currency})`, 1.1, R), col('Taxable value (INR)', 1.3, R)],
        rows: s.items.map((i, n) => ({ cells: [n + 1, i.name, i.hsn, count(i.qty), i.unit, money(i.amount, s.currency), inrText(values[n])] })),
      },
      totals: [['Total taxable value (INR)', s.rate ? money(values.reduce((a, b) => a + cents(b), 0) / 100, 'INR') : null, { strong: true }]],
      generatedNote: 'For entering on the e-way bill portal. Tax is not calculated by the ERP.',
    });
  },
};

const purchaseBills = {
  'by-carton-no-export-invoice-balance-shipment': (s) => build(s, ['invoice_no', 'suppliers', 'bills', 'cartons', 'carton_items', 'packed'], {
    title: 'PURCHASE BILLS - AGAINST EXPORT INVOICE',
    facts: internalFacts(s),
    table: {
      columns: [col('Carton', 0.9), col('Item', 2), col('Supplier bill', 1.6), col('Purchased', 0.9, R), col('Shipped earlier', 0.8, R), col('This invoice', 0.8, R), col('Balance', 0.8, R), col('Unit', 0.6)],
      rows: s.items.map((i) => ({
        cells: [i.cartonNos || '-', i.name, i.bills || '-', i.poLines.length ? count(i.purchased) : '-', count(i.shippedBefore), count(i.qty), i.poLines.length ? count(i.purchased - i.shippedBefore - Number(i.qty)) : '-', i.unit],
        sub: [i.detail, i.poNums && `PO ${i.poNums}`].filter(has).join('  |  '),
      })),
    },
    generatedNote: 'Purchased = received on goods receipts (or ordered, when the goods went straight from the supplier). Balance = purchased - shipped earlier - this invoice.',
  }),
  'by-carton-no-item-description-supplier': (s) => {
    const line = (carton, i, description, qty, unit) => ({ carton, i, description, qty, unit, value: i && has(i.cost) ? Math.round(Number(qty) * cents(i.cost)) / 100 : null });
    const lines = s.cartons.length
      ? s.cartons.flatMap((c) => c.lines.map((l) => line(c.carton_no, l.item, l.description, l.qty, l.unit)))
      : s.items.map((i) => line('-', i, i.name, i.qty, i.unit));
    return build(s, ['suppliers', 'bills', 'cartons', 'carton_items', 'packed'], {
      title: 'PURCHASE BILLS - BY CARTON & SUPPLIER',
      facts: internalFacts(s),
      table: {
        columns: [col('Carton', 0.7), col('Description', 1.9), col('Supplier', 1.8), col('Bill no.', 1.2), col('Qty', 0.6, R), col('Unit', 0.5), col('Rate (Rs.)', 0.8, R), col('Value (Rs.)', 1, R)],
        rows: lines.map((l) => ({
          cells: [l.carton, l.description, [l.i?.suppliers || '-', l.i?.supplierGstin && `GSTIN ${l.i.supplierGstin}`].filter(Boolean).join('\n'), l.i?.bills || '-', count(l.qty), l.unit, has(l.i?.cost) ? money(l.i.cost, 'INR') : '-', l.value === null ? '-' : money(l.value, 'INR')],
        })),
      },
      totals: [['Total value (Rs.)', money(lines.reduce((sum, l) => sum + cents(l.value), 0) / 100, 'INR'), { strong: true }]],
      generatedNote: 'Value = quantity x purchase order rate, before tax.',
    });
  },
};

const deliveryChallan = (s) => build(s, ['forwarder', 'vehicle', 'packages', 'gross', 'marks', 'pol', 'cartons_agree', 'weights_agree'], {
  title: 'DELIVERY CHALLAN',
  parties: [
    { title: 'Deliver to (forwarder / CHA)', lines: [s.doc.forwarder_name || '-', s.doc.forwarder_address] },
    { title: 'Transport', lines: [s.doc.vehicle_no ? `Vehicle: ${s.doc.vehicle_no}` : 'Vehicle: -', s.doc.driver_cell && `Driver: ${s.doc.driver_cell}`] },
  ],
  facts: [...invoiceFacts(s), ['Port of loading', s.doc.port_of_loading_name], ['Final destination', s.destination], ['Booking no.', s.doc.booking_no], ['Container / seal', s.container]],
  table: {
    columns: [col('Marks & nos.', 2.2), col('Packages', 1), col('Description of goods', 2.6), col('Quantity', 1.1, R), col('Gross weight', 1, R)],
    rows: [{ cells: [s.doc.marks_and_numbers, has(s.packages) ? `${s.packages} ${s.kind}` : '', s.doc.goods_description || uniq(s.items.map((i) => i.name)).join(', '), byUnit(s.items), kg(s.gross)] }],
  },
  signatures: [{ label: "Receiver's signature & stamp" }, { label: 'Authorised Signatory', forCompany: true }],
  generatedNote: 'Goods sent for export; not a tax invoice.',
});

const vgm = {
  'lcl-shipment': (s) => build(s, ['booking', 'packages', 'gross', 'pol', 'pod', 'weights_agree', 'cartons_agree'], {
    title: 'CARGO WEIGHT DECLARATION (VGM) - LCL',
    parties: [s.exporter, { title: 'To (forwarder / consolidator)', lines: [s.doc.forwarder_name || '-', s.doc.forwarder_address] }],
    facts: [...invoiceFacts(s), ['Booking no.', s.doc.booking_no], ['Port of loading', s.doc.port_of_loading_name], ['Port of discharge', s.doc.port_of_discharge_name], ...packageFacts(s), ['Weighed on (date / time)', BLANK], ['Weighbridge / slip no.', BLANK]],
    sections: [{ title: 'Declaration', text: `We declare that the gross weight of the cargo described above, including all packing, is ${kg(s.gross) || BLANK}, for use in working out the verified gross mass of the container it is loaded in (SOLAS chapter VI, regulation 2).` }],
  }),
  'fcl-shipment': (s) => build(s, ['booking', 'container', 'gross', 'pol', 'pod', 'weights_agree', 'cartons_agree'], {
    title: 'VERIFIED GROSS MASS (VGM) - FCL',
    parties: [s.exporter, { title: '24 x 7 contact', lines: [s.letterhead.settings.signatory_name || BLANK, s.letterhead.company.phone, s.letterhead.company.email] }],
    facts: [
      ['Booking no.', s.doc.booking_no], ['Container / seal no.', s.container], ['Container size (20 / 40 / other)', BLANK], ['Container type', BLANK],
      ['Max. permissible weight (CSC plate)', BLANK], ['Cargo + packing weight', kg(s.gross)], ['Container tare weight', BLANK], ['Verified gross mass', BLANK],
      ['Method used (1 / 2)', BLANK], ['Weighed on (date / time)', BLANK], ['Weighbridge reg. / slip no.', BLANK], ['Hazardous (UN no. / IMDG class)', BLANK],
      ['Port of loading', s.doc.port_of_loading_name], ['Port of discharge', s.doc.port_of_discharge_name], ...invoiceFacts(s),
    ],
    factsPerRow: 4,
    sections: [{ title: 'Declaration', text: 'We declare that the verified gross mass above was obtained by method 1 (weighing the packed container) or method 2 (cargo and packing weight plus the container tare weight), as required by SOLAS chapter VI, regulation 2.' }],
    generatedNote: 'Blank boxes are filled in from the container door and the weighbridge slip.',
  }),
};

const billOfLadingDraft = (s) => build(s, ['addresses', 'booking', 'vessel', 'pol', 'pod', 'destination', 'packages', 'goods_description', 'marks', 'gross', 'measurement', 'weights_agree', 'cartons_agree'], {
  title: 'BILL OF LADING',
  number: s.doc.bl_no || s.doc.doc_num,
  mark: 'DRAFT FOR CONFIRMATION - NOT NEGOTIABLE',
  parties: [{ ...s.exporter, title: 'Shipper' }, s.consignee, s.notify],
  facts: [
    ['Booking no.', s.doc.booking_no], ['B/L no.', s.doc.bl_no], ['Vessel', s.doc.vessel_flight_no], ['Voyage no.', s.doc.voyage_no],
    ['Pre-carriage by', s.doc.pre_carriage_by], ['Place of receipt', s.doc.place_of_receipt], ['Port of loading', s.doc.port_of_loading_name], ['Port of discharge', s.doc.port_of_discharge_name],
    ['Transshipment to', s.doc.transshipment_port], ['Final destination', s.destination], ['Invoice no. / date', [s.doc.invoice_no, day(s.doc.invoice_date)].filter(has).join(' / ')], ['Freight', s.doc.freight_terms],
    ['Freight prepaid at', s.doc.freight_prepaid_at], ['Freight payable at', s.doc.freight_payable_at], ['Total prepaid in', s.doc.total_prepaid_in], ['Exchange rate', s.doc.ex_rate],
    ['No. of original B(s)/L', s.doc.no_of_original_bls], ['Place of issue', s.doc.bl_place_of_issue], ['Date of issue', day(s.doc.bl_date_of_issue)], ['Net weight', kg(s.net)],
  ],
  table: {
    columns: [col('Container / seal no.', 1.4), col('Marks & nos.', 1.6), col('Packages', 0.9), col('Description of goods', 2.6), col('Gross weight', 1, R), col('CBM', 0.6, R)],
    rows: [{ cells: [s.container, s.doc.marks_and_numbers, has(s.packages) ? `${s.packages} ${s.kind}` : '', [has(s.doc.goods_description) && `SAID TO CONTAIN ${has(s.packages) ? `${s.packages} ` : ''}${s.kind} CONTAINING ${s.doc.goods_description}`, uniq(s.items.map((i) => i.hsn)).length && `HSN: ${uniq(s.items.map((i) => i.hsn)).join(', ')}`].filter(Boolean).join('\n'), kg(s.gross), has(s.doc.total_measurement) ? Number(s.doc.total_measurement) : ''] }],
  },
  signatures: [],
  generatedNote: 'Draft particulars for the shipping line. The line issues the final bill of lading.',
});

const eInvoice = (s) => {
  const values = s.items.map((i) => inr(s, i.amount));
  return build(s, ['invoice_no', 'invoice_date', 'gstin', 'hsn', 'price', 'rate', 'pol'], {
    title: 'E-INVOICE DETAILS',
    parties: [s.exporter, { ...s.buyer, lines: [...(s.buyer?.lines || []).slice(0, 4), 'GSTIN: URP (unregistered - export)', 'Place of supply: 96 (other country)'] }],
    facts: [
      ...invoiceFacts(s), ['Document type', 'INV - Tax invoice'], ['Supply type', 'Export (EXPWP / EXPWOP)'], ['Currency', s.currency],
      ['Exchange rate', s.rate && s.currency !== 'INR' ? `1 ${s.currency} = Rs. ${s.rate}` : null], ['Port of loading', s.doc.port_of_loading_name], ['Country', s.country],
    ],
    table: {
      columns: [col('#', 0.35, 'center'), col('Description', 2.4), col('HSN', 0.9), col('Qty', 0.7, R), col('Unit', 0.6), col(`Value (${s.currency})`, 1.1, R), col('Unit price (INR)', 1.1, R), col('Assessable value (INR)', 1.2, R)],
      rows: s.items.map((i, n) => ({ cells: [n + 1, i.name, i.hsn, count(i.qty), i.unit, money(i.amount, s.currency), inrText(inr(s, i.price)), inrText(values[n])] })),
    },
    totals: [['Total assessable value (INR)', s.rate ? money(values.reduce((a, b) => a + cents(b), 0) / 100, 'INR') : null, { strong: true }]],
    sections: [{ title: 'IRN', text: has(s.irn) ? [s.irn, s.irnRemarks].filter(has).join('\n') : 'Not recorded yet. Enter it on the Generate Documents tab once the GST portal has issued it.' }],
    generatedNote: 'Details for the GST invoice registration portal, which issues the IRN and signed QR code. IGST is not calculated by the ERP.',
  });
};

// ---------------- letters ----------------

const shipmentFacts = (s) => [
  ...invoiceFacts(s), ['Invoice value', `${s.currency} ${money(s.total, s.currency)}`], ['Terms of delivery', s.doc.incoterm_name], ['Terms of payment', s.order.payment_terms],
  ['B/L no. / date', [s.doc.bl_no, day(s.doc.bl_date_of_issue)].filter(has).join(' / ')], ['Vessel / flight', s.doc.vessel_flight_no], ['Shipment date', day(s.doc.shipment_date)],
  ['Port of loading', s.doc.port_of_loading_name], ['Port of discharge', s.doc.port_of_discharge_name], ['Packages', has(s.packages) ? `${s.packages} ${s.kind}` : null],
];
const ourBank = (s) => [s.letterhead.settings.bank_name, s.letterhead.settings.bank_branch].filter(has).join(', ') || BLANK;
const buyerTo = (s) => ({ title: 'To', lines: [s.buyer?.lines[0], s.order.contact_person && `Attn: ${s.order.contact_person}`, s.order.email] });
const LETTER_NEEDS = ['invoice_no', 'invoice_date', 'price', 'freight', 'insurance', 'bank', 'bl_no'];
const invoiceName = (s) => `invoice ${s.doc.invoice_no || BLANK}${s.doc.invoice_date ? ` dated ${day(s.doc.invoice_date)}` : ''}`;

const bankDocs = {
  'gr-waiver': (s) => build(s, [...LETTER_NEEDS, 'iec'], {
    title: 'REQUEST FOR GR WAIVER',
    parties: [{ title: 'To', lines: ['The Manager', ourBank(s)] }, s.buyer],
    facts: [...shipmentFacts(s), ['Our account no.', s.letterhead.settings.bank_account_number], ['IEC', s.letterhead.settings.iec_code]],
    sections: [{ title: 'Request', text: `Dear Sir / Madam,\n\nWe have exported the goods under ${invoiceName(s)}, as detailed above. The original shipping documents are being sent directly to the buyer. We request you to grant a GR waiver for this shipment and to record the export against our account.\n\nThe export proceeds will be received through your bank, and we will submit the documents you need to close the shipment.\n\nYours faithfully,` }],
  }),
  'bill-of-exchange': (s) => {
    const part = (name, other) => ({
      title: `BILL OF EXCHANGE - ${name}`,
      parties: [{ title: 'Drawn on', lines: s.buyer?.lines || [] }, { title: 'Through (buyer\'s bank)', lines: [s.order.bank_name || '-', s.order.swift_code && `SWIFT: ${s.order.swift_code}`] }],
      facts: [['Exchange for', `${s.currency} ${money(s.total, s.currency)}`], ['Date', BLANK], ['Place', BLANK], ['Tenor', s.order.payment_terms || BLANK], ['Invoice no.', s.doc.invoice_no], ['Invoice date', day(s.doc.invoice_date)], ['B/L no.', s.doc.bl_no], ['B/L date', day(s.doc.bl_date_of_issue)]],
      sections: [{ title: 'Order', text: `On the tenor stated above, pay this ${name} of Exchange (${other} of the same tenor and date being unpaid) to the order of ${ourBank(s)} the sum of ${words(s)}.\n\nValue received against shipment of ${has(s.packages) ? `${s.packages} ${s.kind}` : 'goods'} under ${invoiceName(s)}.` }],
    });
    return build(s, [...LETTER_NEEDS, 'payment_terms'], part('FIRST', 'SECOND'), part('SECOND', 'FIRST'));
  },
};

const buyerDocs = {
  'gr-release-email': (s) => build(s, LETTER_NEEDS, {
    title: 'SHIPPING DOCUMENTS RELEASED',
    parties: [buyerTo(s)],
    facts: shipmentFacts(s),
    bank: true,
    sections: [{ title: `Subject: Shipping documents - invoice ${s.doc.invoice_no || BLANK}`, text: `Dear ${s.order.contact_person || 'Sir / Madam'},\n\nThe goods under ${invoiceName(s)} have been shipped as detailed above. The original shipping documents have been released directly to you, so that you can clear the goods.\n\nPlease arrange payment of ${s.currency} ${money(s.total, s.currency)}${has(s.order.payment_terms) ? ` as agreed (${s.order.payment_terms})` : ''} to our bank account shown here, and send us the SWIFT copy once it is paid.\n\nKind regards,` }],
  }),
  'bill-of-exchange-intimation': (s) => build(s, [...LETTER_NEEDS, 'payment_terms'], {
    title: 'BILL OF EXCHANGE INTIMATION',
    parties: [buyerTo(s), { title: "Buyer's bank", lines: [s.order.bank_name || '-', s.order.swift_code && `SWIFT: ${s.order.swift_code}`] }],
    facts: shipmentFacts(s),
    sections: [{ title: `Subject: Documents sent through bank - invoice ${s.doc.invoice_no || BLANK}`, text: `Dear ${s.order.contact_person || 'Sir / Madam'},\n\nThe goods under ${invoiceName(s)} have been shipped as detailed above. We have drawn a bill of exchange on you for ${s.currency} ${money(s.total, s.currency)} and submitted it with the shipping documents to our bank, ${ourBank(s)}, for collection${has(s.order.bank_name) ? ` through ${s.order.bank_name}` : ' through your bank'}.\n\nPlease honour the bill when it is presented${has(s.order.payment_terms) ? ` (${s.order.payment_terms})` : ''}, so that the documents can be released to you.\n\nKind regards,` }],
  }),
};

/** checklist type code → builder, or variant slug → builder. Slugs match the type's variant labels. */
export const SHIPPING_DOCUMENTS = {
  packing_list: packingList,
  item_summary: itemSummary,
  export_invoice: exportInvoice,
  purchase_bills: purchaseBills,
  delivery_challan: deliveryChallan,
  vgm,
  bl_draft: billOfLadingDraft,
  e_invoice: eInvoice,
  bank_docs: bankDocs,
  buyer_docs: buyerDocs,
};

/** { filename, buffer, missing }, or null when the shipment or the variant does not exist. */
export const buildShippingDocument = async (id, code, variant) => {
  const entry = SHIPPING_DOCUMENTS[code];
  const builder = typeof entry === 'function' ? entry : Object.hasOwn(entry || {}, variant ?? '') ? entry[variant] : null;
  if (!builder) return null;
  const shipment = await loadShipment(id);
  if (!shipment) return null;
  return { filename: `${[shipment.doc.doc_num.replace(/[/\\]/g, '-'), code.replace(/_/g, '-'), variant].filter(Boolean).join('-')}.pdf`, ...builder(shipment) };
};
