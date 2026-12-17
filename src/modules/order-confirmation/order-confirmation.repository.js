import { pool } from '../../config/database.js';
import { brandSpecRepository } from '../brand/brand-spec.repository.js';

export const orderConfirmationRepository = {
  findById: async (id) => {
    const [rows] = await pool.query(`
      SELECT oc.*, cmp.code as company_code, COALESCE(cmp.short_name, cmp.name) as company_label,
             br.name as brand_name, uc.name as canceller_name
      FROM order_confirmations oc
      LEFT JOIN companies cmp ON cmp.id = oc.company_id
      LEFT JOIN brands br ON br.id = oc.brand_id
      LEFT JOIN users uc ON uc.id = oc.cancelled_by
      WHERE oc.id = ? AND oc.deleted_at IS NULL
    `, [id]);
    
    if (!rows.length) return null;
    const oc = rows[0];

    const [items] = await pool.query(`
      SELECT * FROM order_confirmation_items 
      WHERE order_confirmation_id = ?
      ORDER BY sort_order ASC
    `, [id]);

    for (const item of items) {
      const [colours] = await pool.query(`
        SELECT * FROM order_confirmation_item_colours 
        WHERE order_confirmation_item_id = ? 
        ORDER BY sort_order ASC
      `, [item.id]);

      for (const colour of colours) {
        const [sizes] = await pool.query(`
          SELECT * FROM order_confirmation_item_sizes 
          WHERE order_confirmation_item_colour_id = ? 
          ORDER BY sort_order ASC
        `, [colour.id]);
        colour.sizes = sizes;
      }
      item.colours = colours;
    }
    
    oc.items = await brandSpecRepository.attach(items, () => oc.brand_id);
    return oc;
  },

  create: async (connection, data) => {
    const { items, ...header } = data;
    const timestamp = new Date();
    
    const [result] = await connection.query(`
      INSERT INTO order_confirmations (
        company_id, oc_num, financial_year, mode, oc_date, buyer_ref, source_inquiry_id, buyer_id, brand_id, category_id,
        document_format_id, agent_id, agent_commission_type, agent_commission_value, currency_id,
        incoterm, ship_method, shipment_date, pol, pod, payment_terms, delivery_details, packing_details,
        remarks, status, created_by, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      header.company_id ?? null, header.oc_num, header.financial_year, header.mode || 'oc', header.oc_date, header.buyer_ref || null,
      header.source_inquiry_id || null, header.buyer_id, header.brand_id || null, header.category_id, header.document_format_id,
      header.agent_id || null, header.agent_commission_type || null, header.agent_commission_value || null,
      header.currency_id, header.incoterm || null, header.ship_method || null, header.shipment_date || null,
      header.pol || null, header.pod || null, header.payment_terms || null, header.delivery_details || null,
      header.packing_details || null, header.remarks || null, header.status || 'draft',
      header.created_by || null, header.updated_by || null, timestamp, timestamp
    ]);

    return result.insertId;
  },

  update: async (connection, id, data) => {
    const timestamp = new Date();
    
    await connection.query(`
      UPDATE order_confirmations SET
        company_id = ?, mode = ?, oc_date = ?, buyer_ref = ?, buyer_id = ?, brand_id = ?, category_id = ?,
        document_format_id = ?, agent_id = ?, agent_commission_type = ?, agent_commission_value = ?,
        currency_id = ?, incoterm = ?, ship_method = ?, shipment_date = ?, pol = ?, pod = ?,
        payment_terms = ?, delivery_details = ?, packing_details = ?, remarks = ?, status = ?,
        updated_by = ?, updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `, [
      data.company_id ?? null, data.mode || 'oc', data.oc_date, data.buyer_ref || null, data.buyer_id, data.brand_id || null, data.category_id,
      data.document_format_id, data.agent_id || null, data.agent_commission_type || null, data.agent_commission_value || null,
      data.currency_id, data.incoterm || null, data.ship_method || null, data.shipment_date || null,
      data.pol || null, data.pod || null, data.payment_terms || null, data.delivery_details || null,
      data.packing_details || null, data.remarks || null, data.status || 'draft',
      data.updated_by || null, timestamp, id
    ]);
  },

  /** Replaces the order's lines (none may still be referenced) and returns the new line ids, in order. */
  syncItems: async (connection, ocId, items = []) => {
    await connection.query('DELETE FROM order_confirmation_items WHERE order_confirmation_id = ?', [ocId]);

    let sortOrder = 0;
    const ids = [];

    for (const item of items) {
      let qty = 0;
      let amount = 0;
      const price = parseFloat(item.price) || 0;
      
      // Calculate qty first from sizes if present
      if (item.colours && Array.isArray(item.colours)) {
        for (const colour of item.colours) {
          if (colour.sizes && Array.isArray(colour.sizes)) {
            for (const size of colour.sizes) {
              qty += parseInt(size.qty, 10) || 0;
            }
          }
        }
      }
      
      if (qty === 0) {
          qty = parseInt(item.qty, 10) || 0;
      }

      amount = qty * price;
      
      const customValuesJson = item.custom_values ? JSON.stringify(item.custom_values) : null;

      const [itemResult] = await connection.query(`
        INSERT INTO order_confirmation_items (
          order_confirmation_id, sort_order, design_no, description, product_id, supplier_id,
          unit, fob_value_id, price, cost_price, qty, amount, remarks, custom_values
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        ocId, sortOrder++, item.design_no || null, item.description || null, item.product_id || null,
        item.supplier_id || null, item.unit || null, item.fob_value_id || null, item.price || null,
        item.cost_price || null, qty, amount, item.remarks || null, customValuesJson
      ]);

      const itemId = itemResult.insertId;
      ids.push(itemId);

      if (item.colours && Array.isArray(item.colours)) {
        let colourSortOrder = 0;
        for (const colour of item.colours) {
          const [colourResult] = await connection.query(`
            INSERT INTO order_confirmation_item_colours (order_confirmation_item_id, colour, sort_order)
            VALUES (?, ?, ?)
          `, [itemId, colour.colour || null, colourSortOrder++]);

          const colourId = colourResult.insertId;

          if (colour.sizes && Array.isArray(colour.sizes)) {
            let sizeSortOrder = 0;
            for (const size of colour.sizes) {
              // Ignore completely empty size rows
              if (!size.size && (!size.qty || parseInt(size.qty, 10) === 0)) continue;

              await connection.query(`
                INSERT INTO order_confirmation_item_sizes (order_confirmation_item_colour_id, size, qty, sort_order)
                VALUES (?, ?, ?, ?)
              `, [colourId, size.size || '', parseInt(size.qty, 10) || 0, sizeSortOrder++]);
            }
          }
        }
      }
    }

    return ids;
  },
};
