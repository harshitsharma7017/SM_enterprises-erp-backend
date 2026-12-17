/**
 * The example order behind `npm run demo`, played through the real API so
 * every number, status and stock movement is the platform's own.
 *
 * Harbour & Pine (UK) orders 600 shirts and 600 belts. 40 shirts fail the
 * quality check and go back to the supplier with a debit note; they are
 * replaced by 40 sewn in-house from fabric bought through planning. The full
 * order is then dispatched, invoiced and exported.
 *
 * All names, numbers and GSTINs are made up.
 */
import { pool } from '../src/config/database.js';
import { PdfCanvas } from '../src/utils/pdf-canvas.js';

/** "YYYY-MM-DD", `days` from today. */
const day = (days = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const sampleFile = (title) => {
  const c = new PdfCanvas();
  c.addPage();
  c.text('SAMPLE FILE', 60, 90, { size: 22, font: 'Helvetica-Bold' });
  c.text(`Stands in for: ${title}`, 60, 120, { size: 12 });
  c.text('Demo data only. Not a real document.', 60, 140, { size: 12 });
  return c.build();
};

export async function playScenario({ base, email, password }) {
  let token;
  const call = async (method, path, body) => {
    const form = body instanceof FormData;
    const res = await fetch(base + path, {
      method,
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(!form && { 'Content-Type': 'application/json' }) },
      body: form ? body : body && JSON.stringify(body),
    });
    const json = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    if (!res.ok) throw new Error(`${method} ${path}: ${json?.message || res.status} ${JSON.stringify(json?.errors || '')}`);
    const data = json?.data ?? json;
    // Masters answer { data: { buyer: {…} } }, the rest { data: {…} }.
    const only = data && !Array.isArray(data) && Object.values(data).length === 1 ? Object.values(data)[0] : null;
    return only?.id ? only : data;
  };
  const get = (path) => call('GET', path);
  const post = (path, body = {}) => call('POST', path, body);
  const idOf = async (table, column, value) => {
    const [[row]] = await pool.query('SELECT id FROM ?? WHERE ?? = ? LIMIT 1', [table, column, value]);
    if (!row) throw new Error(`${table} has no "${value}"`);
    return row.id;
  };
  const tour = [];
  const show = (group, title, path, note) => tour.push({ group, title, path, note });

  const login = await post('/auth/login', { email, password });
  token = login.token;

  // ---------------- masters ----------------
  const company_id = 1;
  const company = await get(`/administration/companies/${company_id}`);
  await call('PUT', `/administration/companies/${company_id}`, {
    code: company.code, name: company.name, short_name: company.short_name, is_active: true,
    address: 'Plot 12, Industrial Estate\nMumbai, Maharashtra 400093\nIndia', phone: '+91 22 0000 0000', email: 'office@example.com', gstin: '27AAAAA0000A1Z5',
  });
  await call('PUT', `/administration/companies/${company_id}/letterhead`, {
    tagline: 'Garment exporters', pan: 'AAAAA0000A', iec_code: 'AAAAA0000A', bank_name: 'Example Bank', bank_branch: 'Fort, Mumbai', bank_account_name: company.name,
    bank_account_number: '000000000000', bank_ifsc: 'EXMP0000001', bank_swift: 'EXMPINBB', signatory_name: 'Asha Rao', signatory_designation: 'Director',
    purchase_terms: 'Goods are subject to quality inspection on receipt.', sales_terms: 'Prices are FOB Nhava Sheva.',
  });

  const [uk, india, inr, gbp, fob, basis, sea, terms45, port, nhava, registered, merchandiser] = await Promise.all([
    idOf('countries', 'iso_code', 'GB'), idOf('countries', 'iso_code', 'IN'), idOf('currencies', 'iso_code', 'INR'), idOf('currencies', 'iso_code', 'GBP'),
    idOf('incoterms', 'code', 'FOB'), idOf('calculation_bases', 'name', 'Net Value'), idOf('shipment_methods', 'name', 'Sea'), idOf('payment_terms', 'name', '45 Days'),
    idOf('ports', 'code', 'GBFXT'), idOf('ports', 'code', 'INNSA'), idOf('supplier_types', 'code', 'registered_regular'), idOf('designations', 'name', 'Merchandiser'),
  ]);
  const [[format]] = await pool.query('SELECT id FROM document_formats ORDER BY id LIMIT 1');
  const [[bandAA]] = await pool.query("SELECT id FROM price_bands WHERE code = 'AA'");
  const [[gst5]] = await pool.query('SELECT id FROM gst_rates WHERE rate = 5');

  const uom = async (code, name, decimal_places) => {
    const [[row]] = await pool.query('SELECT id FROM uoms WHERE code = ?', [code]);
    return row?.id ?? (await post('/masters/uoms', { code, name, decimal_places, status: 'active' })).id;
  };
  const pcs = await uom('PCS', 'Pieces', 0);
  const mtr = await uom('MTR', 'Metres', 2);
  const category = async (name) => (await post('/masters/categories', { name, status: 'active', format_ids: [format.id] })).id;
  const garments = await category('Garments');
  const materials = await category('Fabric & Trims');
  const materialType = async (code, name) => (await post('/masters/material-types', { company_id, code, name, status: 'active' })).id;
  const fabricType = await materialType('FAB', 'Fabric');
  const trimType = await materialType('TRM', 'Trims');

  const product = async (data) => (await post('/masters/products', { company_id, status: 'active', gst_rate_id: gst5.id, ...data })).id;
  const shirt = await product({ category_id: garments, uom_id: pcs, item_group_code: 'SHIRT', name: 'Cotton Poplin Shirt', name_on_export_document: "Men's 100% Cotton Woven Shirt", unit_po: 'PCS', unit_export: 'PCS', hsn_code: '62052000', price_band_id: bandAA.id, bom: [{ component_name: 'Cotton Poplin 58in', qty: 1.9, unit: 'MTR' }, { component_name: 'Shirt Button 18L', qty: 8, unit: 'PCS' }] });
  const belt = await product({ category_id: garments, uom_id: pcs, item_group_code: 'BELT', name: 'Canvas Belt', name_on_export_document: 'Cotton Canvas Belt', unit_po: 'PCS', unit_export: 'PCS', hsn_code: '62171010' });
  const fabric = await product({ category_id: materials, material_type_id: fabricType, uom_id: mtr, item_group_code: 'POPLN', name: 'Cotton Poplin 58in', unit_po: 'MTR', hsn_code: '52081190', fabric_width_inch: 58 });
  const button = await product({ category_id: materials, material_type_id: trimType, uom_id: pcs, item_group_code: 'BUTTN', name: 'Shirt Button 18L', unit_po: 'PCS', hsn_code: '96062100' });

  const agent = (await post('/masters/agents', { agent_type: 'supplier', name: 'Rohan Textile Agency', display_code: 'ROHAN', calculation_basis_id: basis, status: 'active', categories: [garments], commissions: [{ commission_type: 'percent', amount: 2 }] })).id;
  const party = (data) => ({ company_id, supplier_type_id: registered, country_id: india, credit_days: 45, status: 'active', default_delivery_mode: 'to_warehouse', ...data });
  const apex = (await post('/masters/suppliers', party({ display_code: 'APEX', party_type: 'supplier', company_name: 'Apex Garments', name_on_bill: 'Apex Garments Pvt Ltd', gst_number: '27BBBBB0000B1Z5', address: 'Bhiwandi, Maharashtra', category_ids: [garments], agent_id: agent, agent_commission_type: 'percent', agent_commission_value: 2 }))).id;
  const weaves = (await post('/masters/suppliers', party({ display_code: 'SHREE', party_type: 'supplier', company_name: 'Shree Weaves', name_on_bill: 'Shree Weaves LLP', gst_number: '24CCCCC0000C1Z5', address: 'Surat, Gujarat', category_ids: [materials] }))).id;
  const jobber = (await post('/masters/jobbers', party({ display_code: 'KIRAN', party_type: 'jobber', company_name: 'Kiran Stitching Works', gst_number: '27DDDDD0000D1Z5', address: 'Dharavi, Mumbai', category_ids: [garments] }))).id;
  const buyer = (await post('/masters/buyers', {
    company_id, display_code: 'HARBP', company_name: 'Harbour & Pine Ltd', name_on_export_invoice: 'Harbour & Pine Ltd', contact_person: 'Emma Clarke', contact_designation_id: merchandiser, email: 'emma@example.com',
    address: '14 Quay Street', country_id: uk, pincode: 'M3 3JE', port_id: port, payment_term_id: terms45, incoterm_id: fob, currency_id: gbp, shipment_method_id: sea, category_ids: [garments],
    bank_name: 'Example Bank UK', swift_code: 'EXMPGB2L', status: 'active', carton_markings: [{ label: 'Destination', value: 'FELIXSTOWE', is_required: true }],
  })).id;
  const brand = (await post('/masters/brands', { company_id, code: 'HNP', name: 'Harbour & Pine', status: 'active' })).id;
  await post(`/masters/brands/${brand}/specs`, { product_id: fabric, quality: '60s cotton', width: '58 inch', colour: 'Sky blue', specification: 'Pre-shrunk, 110 GSM' });
  await post('/masters/markups', { supplier_id: apex, buyer_id: buyer, markup_percent: 15, status: 'active' });
  await post('/masters/fob-values', { name: 'Shirts - standard FOB', status: 'active' });

  await call('PUT', '/user-management/company-profile', { company_name: company.name, tagline: 'Garment exporters', address: 'Plot 12, Industrial Estate, Mumbai 400093', phone: '+91 22 0000 0000', email: 'office@example.com', gstin: '27AAAAA0000A1Z5', iec_code: 'AAAAA0000A', signatory_name: 'Asha Rao', signatory_designation: 'Director' });

  const G1 = '1. Set up the masters';
  show(G1, 'Company & letterhead', `/administration/companies/${company_id}`, 'Address, GSTIN, IEC and bank details. They are printed on every document.');
  show(G1, 'Units of measure', '/masters/uoms', 'Pieces and metres, with how many decimals each allows.');
  show(G1, 'Categories', '/masters/categories', 'Garments, and Fabric & Trims.');
  show(G1, 'Order formats', '/masters/formats', 'Which columns an order sheet has.');
  show(G1, 'Material types', '/masters/material-types', 'Fabric and trims, used by planning.');
  show(G1, 'Products', '/masters/products', 'Two garments we sell, and the fabric and buttons they are made from. The shirt also has a recipe: 1.9 m of fabric and 8 buttons each.');
  show(G1, 'Agent', '/masters/agents', 'Rohan Textile Agency earns 2% on purchases from Apex Garments.');
  show(G1, 'Suppliers', '/masters/suppliers', 'Apex Garments makes the shirts and belts; Shree Weaves sells the fabric and buttons.');
  show(G1, 'Jobber', `/masters/jobbers/${jobber}`, 'Kiran Stitching Works, an outside stitching unit.');
  show(G1, 'Buyer', `/masters/buyers/${buyer}`, 'Harbour & Pine Ltd, UK: pays in pounds, 45 days, FOB.');
  show(G1, 'Brand', `/masters/brands/${brand}`, "The buyer's brand, with its fabric specification.");
  show(G1, 'Markup', '/masters/markups', '15% on Apex Garments goods for this buyer.');
  show(G1, 'FOB values', '/masters/fob-values', 'Named FOB value types.');

  // ---------------- the buyer's order: a purchase order ----------------
  const line = (product_id, design_no, description, cost_price, selling_price, colour, sizes) => ({ product_id, design_no, description, unit: 'PCS', cost_price, selling_price, colours: [{ colour, sizes: Object.entries(sizes).map(([size, qty]) => ({ size, qty })) }] });
  const order = { company_id, supplier_id: apex, category_id: garments, document_format_id: format.id, buyer_id: buyer, brand_id: brand, currency_id: gbp, payment_terms: '45 Days' };
  let po = await post('/procurement/purchase-orders', {
    ...order, po_date: day(-30), dispatch_date: day(-8), buyer_ref: 'HP-2041', delivery_details: 'Deliver to our warehouse', packing_details: '50 shirts / 200 belts per carton', status: 'draft',
    items: [line(shirt, 'HP-101', 'Slim fit, full sleeve', 420, 7.5, 'Sky blue', { S: 150, M: 250, L: 200 }), line(belt, 'HP-201', 'Canvas, metal buckle', 95, 1.8, 'Navy', { Free: 600 })],
  });
  po = await post(`/procurement/purchase-orders/${po.id}/confirm`);
  const [shirtLine, beltLine] = po.items;
  const G2 = '2. Buyer order → purchase order';
  show(G2, 'Purchase orders', '/procurement/purchase-orders', 'The process starts here. One order is finished; the others are left at earlier stages for you to try.');
  show(G2, 'The order', `/procurement/purchase-orders/${po.id}`, '600 shirts and 600 belts for Harbour & Pine, bought from Apex Garments. The supplier\'s PDF never shows the buyer or the selling price. Tracking at the bottom shows what was allocated, shipped and invoiced.');

  // ---------------- fabric for our own production, through planning ----------------
  const projection = await post('/planning/brand-projections', { company_id, brand_id: brand, title: 'Harbour & Pine - spring fabric', period_start: day(-30), period_end: day(60), items: [{ product_id: fabric, quantity: '500' }, { product_id: button, quantity: '2000' }] });
  await post(`/planning/brand-projections/${projection.id}/finalize`);
  await post('/planning/material-requirements/generate', { brand_projection_id: projection.id });
  const [requirements] = await pool.query('SELECT mr.id, bpi.quantity FROM material_requirements mr JOIN brand_projection_items bpi ON bpi.id = mr.brand_projection_item_id ORDER BY mr.id');
  const plan = await post('/planning/material-plans', { company_id, title: 'Spring fabric buying', period_start: day(-28), period_end: day(30), items: requirements.map((r) => ({ material_requirement_id: r.id, planned_quantity: String(Number(r.quantity)) })) });
  await post(`/planning/material-plans/${plan.id}/mark-planned`);
  const planned = await get(`/planning/material-plans/${plan.id}`);
  const materialPo = await post('/procurement/purchase-orders', {
    origin: 'material_plan', company_id, material_plan_id: plan.id, supplier_id: weaves, po_date: day(-27), dispatch_date: day(-20),
    items: planned.items.map((i) => ({ material_plan_item_id: i.id, ordered_quantity: String(Number(i.planned_quantity)), cost_price: i.product_id === fabric ? 110 : 1.5 })),
  });
  await post(`/procurement/purchase-orders/${materialPo.id}/confirm`);
  const G3 = '3. Plan and buy fabric';
  show(G3, 'Brand projection', `/planning/brand-projections/${projection.id}`, 'What the brand is expected to need this season: 500 m of fabric and 2,000 buttons.');
  show(G3, 'Material requirements', '/planning/material-requirements', 'Created from the projection, one per material.');
  show(G3, 'Material plan', `/planning/material-plans/${plan.id}`, 'Decides how much of each requirement to buy.');
  show(G3, 'Fabric purchase order', `/procurement/purchase-orders/${materialPo.id}`, 'Raised to Shree Weaves straight from the plan.');

  // ---------------- receiving and quality ----------------
  const store = (await post('/inventory/locations', { company_id, code: 'MAIN', name: 'Main warehouse', status: 'active' })).id;
  const receive = async (purchaseOrderId, date, challan_no, width) => {
    const detail = await get(`/procurement/purchase-orders/${purchaseOrderId}`);
    const grn = await post('/procurement/inward-entries', {
      purchase_order_id: purchaseOrderId, inward_date: date, challan_no, challan_date: date,
      items: detail.items.map((i) => ({ purchase_order_item_id: i.id, received_quantity: String(Number(i.ordered_quantity ?? i.qty)), width_inch: String(width(i)) })),
    });
    await post(`/procurement/inward-entries/${grn.id}/post`);
    const [lots] = await pool.query('SELECT id, product_id, quantity FROM lots WHERE inward_entry_id = ?', [grn.id]);
    return { grn, lotOf: (productId) => lots.find((l) => l.product_id === productId) };
  };
  const inspect = async (lot, date, rejected = 0, defects = null) => {
    const total = Number(lot.quantity);
    const qc = await post('/quality-control', { lot_id: lot.id, inspection_date: date, inspected_quantity: String(total), accepted_quantity: String(total - rejected), rejected_quantity: String(rejected), shade: 'Matches sample', weaving_defects: defects });
    await post(`/quality-control/${qc.id}/complete`);
    await post('/inventory/stock/receive-qc', { quality_inspection_id: qc.id, location_id: store, movement_date: date });
    return qc;
  };
  const fabricIn = await receive(materialPo.id, day(-20), 'SW/3310', (i) => (i.product_id === fabric ? 58 : 1));
  const fabricLot = fabricIn.lotOf(fabric);
  const buttonLot = fabricIn.lotOf(button);
  await inspect(fabricLot, day(-19));
  await inspect(buttonLot, day(-19));
  const goodsIn = await receive(po.id, day(-16), 'APX/1187', () => 1);
  const shirtLot = goodsIn.lotOf(shirt);
  const beltLot = goodsIn.lotOf(belt);
  const shirtQc = await inspect(shirtLot, day(-15), 40, 'Uneven collar stitching on 40 pieces');
  await inspect(beltLot, day(-15));
  const G4 = '4. Receive and check the goods';
  show(G4, 'Goods receipts (GRN)', '/procurement/grn', 'One for the fabric and buttons, one for the shirts and belts.');
  show(G4, 'Receipt of the shirts and belts', `/procurement/grn/${goodsIn.grn.id}`, "All 600 + 600 arrived, against the supplier's challan APX/1187.");
  show(G4, 'Lots', '/procurement/lots', 'Every received item becomes a lot that can be traced from here on.');
  show(G4, 'Quality check', `/quality-control/${shirtQc.id}`, '560 shirts accepted, 40 rejected for uneven collar stitching.');

  // ---------------- rejected goods ----------------
  const ret = await post('/procurement/supplier-returns', { quality_inspection_id: shirtQc.id, return_date: day(-14), quantity: '40', reason: 'Uneven collar stitching' });
  await post(`/procurement/supplier-returns/${ret.id}/post`);
  const note = await post('/finance/debit-notes', { quality_inspection_id: shirtQc.id, supplier_return_id: ret.id, debit_note_date: day(-14), quantity: '40', reason: '40 shirts returned' });
  await post(`/finance/debit-notes/${note.id}/post`);
  const G5 = '5. Send back what failed';
  show(G5, 'Supplier return', `/procurement/returns/${ret.id}`, 'The 40 rejected shirts go back to Apex Garments.');
  show(G5, 'Debit note', `/finance/debit-notes/${note.id}`, '40 shirts at Rs. 420: Rs. 16,800 is claimed back.');

  // ---------------- production of the replacement ----------------
  const productionPlan = await post('/production/plans', { company_id, title: 'Replace 40 rejected shirts', plan_date: day(-14), target_date: day(-9), items: [{ product_id: shirt, planned_quantity: '40', order_confirmation_item_id: shirtLine.order_confirmation_item_id }] });
  await post(`/production/plans/${productionPlan.id}/mark-planned`);
  const [[planLine]] = await pool.query('SELECT id FROM production_plan_items WHERE production_plan_id = ?', [productionPlan.id]);
  const me = login.user.id;
  const issue = await post('/production/material-issues', { company_id, issue_date: day(-13), location_id: store, job_reference: 'HP-2041 replacement', receiver_user_id: me, supervisor_user_id: me, foreman_user_id: me, items: [{ lot_id: fabricLot.id, quantity: '80' }, { lot_id: buttonLot.id, quantity: '320' }] });
  await post(`/production/material-issues/${issue.id}/post`);
  const job = await post('/production/processing', { material_issue_id: issue.id, start_date: day(-13) });
  const jobLines = (await get(`/production/processing/${job.id}`)).items;
  await call('PUT', `/production/processing/${job.id}`, {
    start_date: day(-13), produced_product_id: shirt, production_plan_item_id: planLine.id, produced_uom_id: pcs, produced_quantity: '40',
    items: jobLines.map((l) => (l.lot_id === fabricLot.id ? { id: l.id, consumed_quantity: '76', wastage_quantity: '4', balance_quantity: '0' } : { id: l.id, consumed_quantity: '320', wastage_quantity: '0', balance_quantity: '0' })),
  });
  await post(`/production/processing/${job.id}/complete`, { completion_date: day(-10) });
  await post(`/production/processing/${job.id}/post-output`, { location_id: store, movement_date: day(-10) });
  await post(`/production/plans/${productionPlan.id}/complete`);
  const [[ownLot]] = await pool.query('SELECT id FROM lots WHERE processing_record_id = ?', [job.id]);
  const G6 = '6. Make the replacement shirts';
  show(G6, 'Production plan', `/production/plans/${productionPlan.id}`, '40 shirts to make, linked to the buyer\'s order.');
  show(G6, 'Material issue', `/production/material-issues/${issue.id}`, '80 m of fabric and 320 buttons leave the store.');
  show(G6, 'Processing', `/production/processing/${job.id}`, '76 m used, 4 m wasted, 40 shirts made and put into stock.');

  // ---------------- stock and barcodes ----------------
  await post('/inventory/stock/adjustments', { lot_id: buttonLot.id, location_id: store, direction: 'out', quantity: '12', reason: 'Damaged in storage', movement_date: day(-9) });
  const codes = [];
  for (const lot of [shirtLot, beltLot, ownLot, fabricLot]) codes.push(await post('/barcodes', { lot_id: lot.id }));
  for (const code of codes) await post('/barcodes/scan', { barcode: code.barcode_value, company_id, context: 'lookup' });
  const G7 = '7. Stock and barcodes';
  show(G7, 'Stock', '/inventory/stock', 'What is on hand now, by lot. The shirts and belts have been shipped; fabric and buttons remain.');
  show(G7, 'Stock ledger', '/inventory/ledger', 'Every movement in and out, including a 12-button write-off.');
  show(G7, 'Stock locations', '/inventory/locations', 'The warehouses stock can sit in.');
  show(G7, 'Barcodes', '/barcode/codes', 'A barcode for each lot; open one to print its label.');
  show(G7, 'Scan', '/barcode/scan', 'Scan with a camera, or type a barcode from the list.');
  show(G7, 'Scan history', '/barcode/history', 'Who scanned what, and when.');

  // ---------------- proforma, allocation, dispatch, invoice ----------------
  const bothLines = [{ order_confirmation_item_id: shirtLine.order_confirmation_item_id, quantity: '600' }, { order_confirmation_item_id: beltLine.order_confirmation_item_id, quantity: '600' }];
  const proforma = await post('/finance/proforma-invoices', { order_confirmation_id: po.order_confirmation_id, pi_date: day(-28), valid_until: day(2), items: bothLines });
  await post(`/finance/proforma-invoices/${proforma.id}/issue`);
  await call('PUT', `/finance/proforma-invoices/${proforma.id}/commercial-reference`, { confirmation_reference: 'Email from Emma Clarke', confirmation_date: day(-27) });
  const shipLines = [[shirtLine, shirtLot, '560'], [shirtLine, ownLot, '40'], [beltLine, beltLot, '600']];
  for (const [item, lot, quantity] of shipLines) await post(`/procurement/purchase-orders/${po.id}/allocations`, { order_confirmation_item_id: item.order_confirmation_item_id, lot_id: lot.id, quantity });
  const dispatch = await post('/dispatches', {
    dispatch_type: 'STOCK_DISPATCH', order_confirmation_id: po.order_confirmation_id, location_id: store, dispatch_date: day(-8), transporter: 'Seaways Logistics', vehicle_no: 'MH 00 AB 0000',
    items: shipLines.map(([item, lot, quantity]) => ({ order_confirmation_item_id: item.order_confirmation_item_id, lot_id: lot.id, quantity })),
  });
  await post(`/dispatches/${dispatch.id}/post`);
  const billable = await get(`/finance/invoices/form-data?order_confirmation_id=${po.order_confirmation_id}`);
  const invoice = await post('/finance/invoices', { invoice_date: day(-8), proforma_invoice_id: proforma.id, items: billable.lines.map((l) => ({ dispatch_item_id: l.dispatch_item_id, quantity: String(Number(l.dispatched_quantity)) })) });
  await post(`/finance/invoices/${invoice.id}/issue`);
  const issued = await get(`/finance/invoices/${invoice.id}`);
  const G8 = '8. Ship and invoice';
  show(G8, 'Proforma invoice', `/finance/proforma-invoices/${proforma.id}`, 'Sent to the buyer before shipping: GBP 5,580.');
  show(G8, 'Order tracking', `/procurement/purchase-orders/${po.id}`, '560 bought shirts and the 40 we made are allocated to the order, then dispatched.');
  show(G8, 'Dispatch', `/dispatch/${dispatch.id}`, 'All 1,200 pieces leave the warehouse, with a delivery challan.');
  show(G8, 'Invoice', `/finance/invoices/${invoice.id}`, 'Billed for what was dispatched, at the prices on the purchase order.');

  // ---------------- export ----------------
  const shipment = await post(`/procurement/purchase-orders/${po.id}/export-document`);
  const path = `/export/documents/${shipment.id}`;
  const draft = await get(path);
  const itemOf = (productId) => draft.items.find((i) => i.product_id === productId);
  const carton = (n, productId, qty, net, gross) => ({ carton_no: String(n), dimensions: '60 x 40 x 25 cm', net_weight: net, gross_weight: gross, lines: [{ export_document_item_id: itemOf(productId).id, description: productId === shirt ? "Men's cotton shirts" : 'Canvas belts', unit: 'PCS', qty }] });
  await call('PUT', path, {
    buyer_id: buyer, currency_id: gbp, incoterm_id: fob, port_of_loading_id: nhava, port_of_discharge_id: port, shipment_method_id: sea, shipment_date: day(-6), status: 'in_progress',
    invoice_no: issued.invoice_no, invoice_date: day(-8), final_destination: 'Manchester, United Kingdom', marks_and_numbers: 'HARBOUR & PINE\nFELIXSTOWE\nC/NO 1-15', total_cartons: 15, package_kind: 'CARTONS',
    gross_weight: 220.5, net_weight: 198, total_measurement: 0.9, carton_dimensions: '60 x 40 x 25 cm', booking_no: 'DEMO-BKG-01', bl_no: 'DEMO-BL-01', bl_date_of_issue: day(-5), vessel_flight_no: 'MV EXAMPLE', voyage_no: '026W',
    goods_description: "MEN'S COTTON WOVEN SHIRTS AND COTTON CANVAS BELTS", ex_rate: '112.50', forwarder_name: 'Seaways Logistics', forwarder_address: 'Nhava Sheva', vehicle_no: 'MH 00 AB 0000', no_of_original_bls: '3/THREE',
    items: draft.items.map((i) => ({ id: i.id, order_confirmation_item_id: i.order_confirmation_item_id, design_no: i.design_no, description: i.description, product_id: i.product_id, unit: i.unit, price: Number(i.price), qty: i.qty, colours: (i.colours || []).map((c) => ({ id: c.id, colour: c.colour, sizes: (c.sizes || []).map((s) => ({ id: s.id, size: s.size, qty: s.qty })) })) })),
    cartons: [...Array.from({ length: 12 }, (_, n) => carton(n + 1, shirt, 50, 11, 12.5)), ...Array.from({ length: 3 }, (_, n) => carton(n + 13, belt, 200, 22, 23.5))],
  });
  const { checklists } = await get(path);
  for (const row of checklists.filter((c) => c.checklist_type_category === 'manual')) {
    await call('PUT', `${path}/checklist/${row.id}`, { done: true, date: day(row.checklist_type_code === 'goods_received_by_client' ? 0 : -6), reference_no: row.checklist_type_code === 'container_seal_numbers' ? 'DEMO0000001 / SEAL 0001' : '' });
  }
  for (const row of checklists.filter((c) => c.checklist_type_category === 'uploaded')) {
    const form = new FormData();
    form.append('file', new Blob([sampleFile(row.checklist_type_name)], { type: 'application/pdf' }), `sample-${row.checklist_type_code}.pdf`);
    await post(`${path}/checklist/${row.id}`, form);
  }
  for (const version of ['packing-list/for-our-record-with-supplier', 'item-summary/raw-data', 'export-invoice/for-customs', 'purchase-bills/by-carton-no-export-invoice-balance-shipment', 'delivery-challan', 'vgm/lcl-shipment', 'bill-of-lading-draft', 'e-invoice', 'bank-docs/gr-waiver', 'buyer-docs/gr-release-email']) await get(`${path}/${version}`);
  const G9 = '9. Pack and export';
  show(G9, 'Packing', `/export/packing/${shipment.id}`, '15 cartons, with what each one holds and weighs. Packing lists print from here.');
  show(G9, 'Export document', `/export/documents/${shipment.id}`, 'The shipment. Open the Generate Documents tab for all 21 PDFs, and Checklist for what came from customs, the shipping line and the bank.');

  // ---------------- work left open, to try by hand ----------------
  const draftPo = await post('/procurement/purchase-orders', { ...order, po_date: day(-1), dispatch_date: day(30), buyer_ref: 'HP-2055', status: 'draft', items: [line(shirt, 'HP-102', 'Regular fit, half sleeve', 390, 6.9, 'White', { M: 100, L: 100 })] });
  const openPo = await post('/procurement/purchase-orders', { ...order, po_date: day(-5), dispatch_date: day(20), buyer_ref: 'HP-2050', status: 'raised', items: [line(belt, 'HP-202', 'Canvas, brass buckle', 110, 2.1, 'Olive', { Free: 300 })] });
  const directPo = await post('/procurement/purchase-orders', { ...order, po_date: day(-12), dispatch_date: day(-3), buyer_ref: 'HP-2046', status: 'raised', items: [line(belt, 'HP-201', 'Canvas, metal buckle', 95, 1.8, 'Black', { Free: 400 })] });
  const direct = await post('/dispatches', { dispatch_type: 'DIRECT_SUPPLIER_DISPATCH', purchase_order_id: directPo.id, dispatch_date: day(-3), transporter: 'Seaways Logistics', items: [{ purchase_order_item_id: directPo.items[0].id, quantity: '250' }] });
  await post(`/dispatches/${direct.id}/post`);

  const G10 = '10. Money';
  show(G10, 'Purchase bills', '/finance/purchase-bills', 'Supplier bills behind each shipment, by carton, as PDFs.');
  show(G10, 'Supplier payments', '/finance/supplier-payments', 'What each purchase order comes to.');
  show(G10, 'Buyer receipts', '/finance/buyer-receipts', 'Shipment value, with whether the payment copy and eBRC have come in.');
  show(G10, 'Agent commission', '/finance/agent-commission', "Rohan Textile Agency's 2% on the Apex Garments orders.");
  show(G10, 'Outstanding', '/reports/outstanding', 'What is still to come in and go out.');

  const G11 = '11. Reports';
  for (const [title, slug, reportNote] of [
    ['Purchase orders', 'purchase-orders', 'Choose the company first, here and in every report. Shows ordered, received and pending for each order.'], ['Goods receipts', 'grns', 'Everything received, by supplier and challan.'], ['Lot stock', 'stock', 'Balance of each lot.'],
    ['Quality / rejections', 'qc', 'Shows the 40 rejected shirts.'], ['Production', 'production', 'Material used, wasted and produced.'], ['Orders & dispatch', 'orders', 'Ordered against shipped for each buyer order.'],
    ['Debit notes', 'debit-notes', 'Claims raised on suppliers.'], ['Barcode history', 'barcodes', 'Each barcode and its scans.'], ['Supplier history', 'supplier-history', 'Orders, rejections and returns for one supplier.'],
    ['Finished material', 'finished-material', 'What our own production has made.'], ['Brand requirements', 'brand-requirements', 'Required against ordered and received.'], ['Lot traceability', 'traceability', 'Choose the company and enter LOT/ plus the year and number, as listed under Lots, to follow a lot from purchase to shipment.'],
    ['Document archive', 'documents', 'A saved copy of every document as it was issued.'], ['Excel import', 'import', 'Bring in masters and projections from Excel, with a check before saving.'],
  ]) show(G11, title, `/reports/${slug}`, reportNote);

  // ---------------- people ----------------
  const [roles] = await pool.query('SELECT id, name FROM roles');
  for (const [name, address, role] of [['Packing Demo', 'packing@example.com', 'Packing'], ['Accounts Demo', 'accounts@example.com', 'Accounts'], ['Quality Demo', 'quality@example.com', 'Quality Checker'], ['Exports Demo', 'exports@example.com', 'Export Documentation & Foreign Payment']]) {
    await post('/user-management/users', { name, email: address, password, password_confirmation: password, is_active: true, role_ids: [roles.find((r) => r.name === role).id] });
  }
  const G12 = '12. People and access';
  show(G12, 'Users', '/user-management/users', 'One login per role. Log in as one of them to see only what that role may see.');
  show(G12, 'Roles', '/user-management/roles', 'What each role can view, create and approve.');
  show(G12, 'Permissions', '/user-management/permissions', 'Every permission the platform checks.');

  show(G12, 'Company profile', '/administration/company-profile', 'General company details. The letterhead printed on documents is set per company, in step 1.');

  const G13 = '13. Try it yourself';
  show(G13, 'Confirm a draft order', `/procurement/purchase-orders/${draftPo.id}`, 'HP-2055 is a draft. Edit it, then press Confirm.');
  show(G13, 'Receive an open order', `/procurement/purchase-orders/${openPo.id}`, 'HP-2050 is waiting for goods. Create a GRN for it, then a quality check.');
  show(G13, 'Finish a part shipment', `/procurement/purchase-orders/${directPo.id}`, 'HP-2046 ships straight from the supplier: 250 of 400 belts have gone. Dispatch the rest and invoice them.');
  return tour;
}
