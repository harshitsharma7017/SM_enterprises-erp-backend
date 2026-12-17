import { pool } from '../../config/database.js';
import { purchaseOrderRepository } from './purchase-order.repository.js';
import { garmentPoRepository } from './garment-po.repository.js';
import { checkSupplier } from './garment-po.service.js';
import { orderConfirmationService } from '../order-confirmation/order-confirmation.service.js';
import { companyScope } from '../../services/company-scope.service.js';
import { numberSeriesService, financialYearFor } from '../../services/number-series.service.js';

const PO_SERIES = { module: 'po', prefix: 'GT/PO/' };
const notFound = () => ({ status: 404, message: 'Purchase Order not found' });

const inTransaction = async (work) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/** Entered quantity of a line: its colour / size grid, or its plain quantity (same rule as the saved qty). */
const lineQuantity = (item) => {
  const grid = (item.colours || []).flatMap((c) => c.sizes || []).reduce((sum, s) => sum + (s.qty || 0), 0);
  return grid || item.qty || 0;
};

/** A draft may be incomplete; a raised PO needs a quantity on every line. */
const assertRaisable = (items) => {
  if (items.length === 0) throw companyScope.error('Add at least one item before raising the purchase order.');
  const missing = items.findIndex((item) => lineQuantity(item) <= 0);
  if (missing >= 0) throw companyScope.error(`Item ${missing + 1} has no quantity.`);
};

/**
 * Replaces a direct PO's lines together with its order record. The PO lines
 * go first: an order line cannot be replaced while a PO line refers to it.
 */
const saveDirectLines = async (connection, po, data, userId) => {
  await purchaseOrderRepository.deleteItems(connection, po.id);
  const orderItemIds = await orderConfirmationService.syncWithPo(connection, po, data, userId);
  await purchaseOrderRepository.syncItems(connection, po.id, data.items.map((item, i) => ({
    ...item, order_confirmation_item_id: orderItemIds[i] ?? null,
  })));
};

export const purchaseOrderService = {
  /** A direct PO: company, supplier and items; with a buyer it also becomes the customer's order. */
  create: async (data, userId) => {
    const id = await inTransaction(async (connection) => {
      const companyId = await companyScope.assertActiveCompany(data.company_id, connection);
      await checkSupplier(connection, data.supplier_id, companyId);
      await orderConfirmationService.assertCompanyLinks(connection, companyId, data);
      if (data.status === 'raised') assertRaisable(data.items);

      const financialYear = financialYearFor();
      await numberSeriesService.ensure(connection, PO_SERIES.module, PO_SERIES.prefix, financialYear);
      const number = await numberSeriesService.nextNumber(connection, PO_SERIES.module, financialYear);
      const po = {
        ...data,
        company_id: companyId,
        po_num: `${PO_SERIES.prefix}${number}/${financialYear}`,
        financial_year: financialYear,
        created_by: userId,
        updated_by: userId,
      };
      po.id = await purchaseOrderRepository.create(connection, po);
      await saveDirectLines(connection, po, data, userId);
      if (data.timeline) await purchaseOrderRepository.syncTimeline(connection, po.id, data.timeline);
      if (data.status === 'raised') await garmentPoRepository.setConfirmed(connection, po.id, userId);
      return po.id;
    });
    return purchaseOrderRepository.findById(id);
  },

  /**
   * Direct PO: everything but the company; once raised, also not the supplier,
   * and it cannot go back to draft. PO raised from an earlier order
   * confirmation: header and lines only, its order is never touched.
   */
  update: async (id, data, userId, { canSeeSales }) => {
    await inTransaction(async (connection) => {
      const po = await garmentPoRepository.lockPo(connection, id);
      if (!po) throw notFound();
      if (po.status === 'cancelled') throw companyScope.error('A cancelled purchase order cannot be edited.');
      // Editing replaces every line, which receipts reference — so it stops once goods are recorded.
      if (await garmentPoRepository.countInwardEntries(connection, id) > 0) {
        throw companyScope.error('Goods receipts exist for this purchase order, so its lines can no longer be edited.');
      }
      if (await garmentPoRepository.countDispatches(connection, id) > 0) {
        throw companyScope.error('Direct dispatches exist for this purchase order, so its lines can no longer be edited.');
      }

      if (po.origin === 'direct') {
        // Saving replaces the buyer and selling prices too, so they must not be dropped by someone who cannot see them.
        if (po.order_confirmation_id && !canSeeSales) {
          throw { status: 403, message: 'This purchase order has a buyer and selling prices; editing it needs the "Sales" permission on purchase orders.' };
        }
        const wasDraft = po.status === 'draft';
        if (!wasDraft && data.supplier_id !== po.supplier_id) throw companyScope.error('The supplier of a raised purchase order cannot be changed.');
        await checkSupplier(connection, data.supplier_id, po.company_id, po.supplier_id);
        await orderConfirmationService.assertCompanyLinks(connection, po.company_id, data);
        const status = wasDraft ? data.status : po.status;
        if (status !== 'draft') assertRaisable(data.items);
        await purchaseOrderRepository.update(connection, id, { ...data, status, updated_by: userId });
        await saveDirectLines(connection, { ...po, supplier_id: data.supplier_id, status }, data, userId);
        if (wasDraft && status === 'raised') await garmentPoRepository.setConfirmed(connection, id, userId);
      } else {
        if (po.company_id === null && data.company_id) {
          const companyId = await companyScope.assertActiveCompany(data.company_id, connection);
          await orderConfirmationService.assignLegacyCompany(connection, po.order_confirmation_id, companyId);
          po.company_id = companyId;
        }
        await companyScope.assertLinks(po.company_id, { productIds: (data.items || []).map((item) => item.product_id) }, connection);
        await purchaseOrderRepository.update(connection, id, {
          ...data, supplier_id: null, category_id: null, document_format_id: null, updated_by: userId,
        });
        if (data.items) await purchaseOrderRepository.syncItems(connection, id, data.items);
      }
      if (data.timeline) await purchaseOrderRepository.syncTimeline(connection, id, data.timeline);
    });
    return purchaseOrderRepository.findById(id);
  },

  delete: async (id) => {
    await inTransaction(async (connection) => {
      const po = await garmentPoRepository.lockPo(connection, id);
      if (!po) throw notFound();
      // Confirmed POs are cancelled, never deleted, so the ordered quantity
      // history they carry stays intact. (Earlier order-confirmation POs could
      // always be deleted.)
      if (po.origin !== 'order_confirmation' && po.status !== 'draft') {
        throw companyScope.error('Only a draft purchase order can be deleted. Cancel it instead.');
      }
      if (await garmentPoRepository.countDispatches(connection, id) > 0) {
        throw companyScope.error('Direct dispatches exist for this purchase order, so it cannot be deleted.');
      }
      if (po.origin === 'direct' && po.order_confirmation_id) {
        await orderConfirmationService.deleteForPo(connection, po.order_confirmation_id);
      }
      await purchaseOrderRepository.delete(connection, id);
    });
  },

  /** The order record behind a PO (its buyer side), for allocation and export documents. */
  orderIdOf: async (id) => {
    const [[po]] = await pool.query('SELECT po_num, order_confirmation_id FROM purchase_orders WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!po) throw notFound();
    if (!po.order_confirmation_id) throw companyScope.error(`${po.po_num} has no buyer.`);
    return po.order_confirmation_id;
  },
};
