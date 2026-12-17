import { orderConfirmationRepository } from './order-confirmation.repository.js';
import { companyScope } from '../../services/company-scope.service.js';

/**
 * The sales side of a purchase order: buyer, currency and selling prices.
 *
 * Nobody enters order confirmations any more. A direct PO that names a buyer
 * owns exactly one order record (order_confirmations), with the PO's number,
 * and is the only thing that writes it. Allocation, dispatch, proforma
 * invoices, invoices and export documents read that record. Orders entered
 * before this change are left as they are.
 *
 * Every function runs inside the caller's transaction, with the PO row locked.
 */

const statusFor = (poStatus) => (poStatus === 'draft' ? 'draft' : 'confirmed');

/** Order lines mirror the PO lines; remarks stay on the PO (they are written for the supplier). */
const orderItem = (item, supplierId) => ({
  design_no: item.design_no,
  description: item.description,
  product_id: item.product_id,
  supplier_id: supplierId,
  unit: item.unit,
  price: item.selling_price,
  cost_price: item.cost_price,
  qty: item.qty,
  colours: item.colours,
});

export const orderConfirmationService = {
  /**
   * Creates, updates or removes the order record so that it matches the PO,
   * and points the PO at it. The PO's own lines must already be deleted: an
   * order line cannot be replaced while a PO line refers to it. Returns the
   * order line id for each item, in order (empty when there is no buyer).
   */
  syncWithPo: async (connection, po, data, userId) => {
    let orderId = po.order_confirmation_id || null;
    if (orderId) await orderConfirmationService.assertEditable(connection, orderId, 'edited');

    if (!data.buyer_id) {
      if (!orderId) return [];
      await orderConfirmationService.assertNoExportDocuments(connection, orderId, 'its buyer cannot be removed');
      await connection.query('UPDATE purchase_orders SET order_confirmation_id = NULL WHERE id = ?', [po.id]);
      await connection.query('DELETE FROM order_confirmations WHERE id = ?', [orderId]);
      return [];
    }

    const [[buyer]] = await connection.query(
      'SELECT agent_id, agent_commission_type, agent_commission_value FROM buyers WHERE id = ?',
      [data.buyer_id]
    );
    const header = {
      company_id: po.company_id,
      oc_num: po.po_num,
      financial_year: po.financial_year,
      mode: 'direct',
      oc_date: data.po_date,
      buyer_ref: data.buyer_ref,
      buyer_id: data.buyer_id,
      brand_id: data.brand_id,
      category_id: data.category_id,
      document_format_id: data.document_format_id,
      ...buyer,
      currency_id: data.currency_id,
      payment_terms: data.payment_terms,
      status: statusFor(po.status),
      created_by: userId,
      updated_by: userId,
    };
    if (orderId) {
      await orderConfirmationRepository.update(connection, orderId, header);
    } else {
      orderId = await orderConfirmationRepository.create(connection, header);
      await connection.query('UPDATE purchase_orders SET order_confirmation_id = ? WHERE id = ?', [orderId, po.id]);
    }
    return orderConfirmationRepository.syncItems(connection, orderId, data.items.map((i) => orderItem(i, po.supplier_id)));
  },

  /** PO draft → raised: its order can now be allocated, dispatched and invoiced. */
  confirmForPo: async (connection, orderId, userId) => {
    await connection.query(
      "UPDATE order_confirmations SET status = 'confirmed', updated_by = ?, updated_at = NOW() WHERE id = ?",
      [userId, orderId]
    );
  },

  /** PO cancelled: the order stays as history. Refused while anything depends on it. */
  cancelForPo: async (connection, orderId, userId) => {
    await orderConfirmationService.assertEditable(connection, orderId, 'cancelled');
    await orderConfirmationService.assertNoExportDocuments(connection, orderId, 'it cannot be cancelled');
    await connection.query(
      "UPDATE order_confirmations SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = ?, updated_by = ?, updated_at = NOW() WHERE id = ?",
      [userId, userId, orderId]
    );
  },

  /** Draft PO deleted: its order goes with it. */
  deleteForPo: async (connection, orderId) => {
    await orderConfirmationService.assertEditable(connection, orderId, 'deleted');
    await orderConfirmationService.assertNoExportDocuments(connection, orderId, 'it cannot be deleted');
    await connection.query('UPDATE order_confirmations SET deleted_at = NOW() WHERE id = ?', [orderId]);
  },

  /**
   * Buyer (if any), brand and item products must exist, and may not belong to
   * a different company. A brand is company-owned: it must belong to the PO's
   * company.
   */
  assertCompanyLinks: async (connection, companyId, data) => {
    const items = data.items || [];
    if (data.buyer_id) {
      const [buyers] = await connection.query('SELECT id FROM buyers WHERE id = ? AND deleted_at IS NULL', [data.buyer_id]);
      if (buyers.length === 0) throw companyScope.error('The selected buyer does not exist.');
    }
    const productIds = [...new Set(items.map((item) => item.product_id).filter(Boolean).map(Number))];
    if (productIds.length > 0) {
      const [found] = await connection.query('SELECT id FROM products WHERE id IN (?) AND deleted_at IS NULL', [productIds]);
      if (found.length !== productIds.length) throw companyScope.error('A selected product does not exist.');
    }
    if (data.brand_id) {
      const [[brand]] = await connection.query('SELECT id, name, company_id FROM brands WHERE id = ? AND deleted_at IS NULL', [data.brand_id]);
      if (!brand) throw companyScope.error('The selected brand does not exist.');
      if (brand.company_id !== companyId) throw companyScope.error(`Brand ${brand.name} belongs to a different company than this purchase order.`);
    }
    await companyScope.assertLinks(companyId, { buyerIds: [data.buyer_id], productIds }, connection);
  },

  /**
   * Nothing may depend on the order's lines when they are replaced or
   * withdrawn: no active allocation, dispatch, proforma invoice, invoice or
   * production plan. Locks the order row.
   */
  assertEditable: async (connection, orderId, action) => {
    const [[order]] = await connection.query('SELECT id, oc_num, status FROM order_confirmations WHERE id = ? FOR UPDATE', [orderId]);
    if (order.status === 'cancelled') throw companyScope.error(`${order.oc_num} is cancelled, so it cannot be ${action}.`);
    const [[uses]] = await connection.query(`
      SELECT
        (SELECT COUNT(*) FROM order_item_production_allocations WHERE order_confirmation_id = ? AND status = 'active') AS allocations,
        (SELECT COUNT(DISTINCT d.id) FROM dispatches d
          LEFT JOIN dispatch_items di ON di.dispatch_id = d.id
          LEFT JOIN order_confirmation_items oci ON oci.id = di.order_confirmation_item_id
          WHERE d.status <> 'cancelled' AND (d.order_confirmation_id = ? OR oci.order_confirmation_id = ?)) AS dispatches,
        (SELECT COUNT(*) FROM proforma_invoices WHERE order_confirmation_id = ? AND status <> 'cancelled') AS proformas,
        (SELECT COUNT(*) FROM invoices WHERE order_confirmation_id = ? AND status <> 'cancelled') AS invoices,
        (SELECT COUNT(DISTINCT pp.id) FROM production_plans pp
          JOIN production_plan_items ppi ON ppi.production_plan_id = pp.id
          JOIN order_confirmation_items oci ON oci.id = ppi.order_confirmation_item_id
          WHERE pp.status <> 'cancelled' AND oci.order_confirmation_id = ?) AS plans
    `, [orderId, orderId, orderId, orderId, orderId, orderId]);
    const found = [
      [uses.allocations, 'stock allocation(s)'], [uses.dispatches, 'dispatch(es)'], [uses.proformas, 'proforma invoice(s)'],
      [uses.invoices, 'invoice(s)'], [uses.plans, 'production plan(s)'],
    ].filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`);
    if (found.length > 0) throw companyScope.error(`${order.oc_num} has ${found.join(', ')}, so it cannot be ${action}.`);

    // Editing re-creates the lines; lines kept as history by cancelled records cannot be removed.
    if (action === 'edited') {
      const [[{ history }]] = await connection.query(`
        SELECT COUNT(*) AS history FROM order_confirmation_items oci
        WHERE oci.order_confirmation_id = ? AND (
          EXISTS (SELECT 1 FROM order_item_production_allocations a WHERE a.order_confirmation_item_id = oci.id)
          OR EXISTS (SELECT 1 FROM dispatch_items di WHERE di.order_confirmation_item_id = oci.id)
          OR EXISTS (SELECT 1 FROM proforma_invoice_items pii WHERE pii.order_confirmation_item_id = oci.id)
          OR EXISTS (SELECT 1 FROM invoice_items ii WHERE ii.order_confirmation_item_id = oci.id))`, [orderId]);
      if (history > 0) {
        throw companyScope.error(`${order.oc_num} has cancelled allocation, dispatch or invoice history on ${history} line(s), so its lines can no longer be edited.`);
      }
    }
  },

  assertNoExportDocuments: async (connection, orderId, consequence) => {
    const [[{ n }]] = await connection.query('SELECT COUNT(*) AS n FROM export_documents WHERE order_confirmation_id = ? AND deleted_at IS NULL', [orderId]);
    if (n > 0) throw companyScope.error(`${n} export document(s) were raised from this purchase order, so ${consequence}.`);
  },

  /**
   * First-time company assignment on a PO created before multi-company
   * support: its order, and the order's other unassigned records (POs, their
   * receipts, export documents), take the same company — deterministic,
   * because they can only have come from this order.
   */
  assignLegacyCompany: async (connection, orderId, companyId) => {
    const [[order]] = await connection.query('SELECT buyer_id, source_inquiry_id FROM order_confirmations WHERE id = ? FOR UPDATE', [orderId]);
    if (order.source_inquiry_id) {
      await companyScope.assertCompatible('inquiries', [order.source_inquiry_id], companyId, 'The source inquiry', connection);
    }
    await companyScope.assertCompatible('order_confirmations', [orderId], companyId, 'The order behind this purchase order', connection);
    const [pos] = await connection.query('SELECT id, supplier_id FROM purchase_orders WHERE order_confirmation_id = ?', [orderId]);
    const poIds = pos.map((p) => p.id);
    await companyScope.assertCompatible('purchase_orders', poIds, companyId, 'A purchase order of the same order', connection);
    const [items] = await connection.query('SELECT product_id FROM order_confirmation_items WHERE order_confirmation_id = ?', [orderId]);
    await companyScope.assertLinks(companyId, {
      buyerIds: [order.buyer_id], productIds: items.map((i) => i.product_id), supplierIds: pos.map((p) => p.supplier_id),
    }, connection);
    const [eds] = await connection.query('SELECT id FROM export_documents WHERE order_confirmation_id = ?', [orderId]);
    await companyScope.assertCompatible('export_documents', eds.map((e) => e.id), companyId, 'An export document of the same order', connection);

    await connection.query('UPDATE order_confirmations SET company_id = ? WHERE id = ? AND company_id IS NULL', [companyId, orderId]);
    await connection.query('UPDATE purchase_orders SET company_id = ? WHERE id IN (?) AND company_id IS NULL', [companyId, poIds]);
    await connection.query('UPDATE inward_entries SET company_id = ? WHERE purchase_order_id IN (?) AND company_id IS NULL', [companyId, poIds]);
    await connection.query('UPDATE export_documents SET company_id = ? WHERE order_confirmation_id = ? AND company_id IS NULL', [companyId, orderId]);
  },
};
