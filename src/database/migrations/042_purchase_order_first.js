/**
 * The process starts from the Purchase Order: inquiries and order
 * confirmations are no longer entered by anyone.
 *
 * purchase_orders
 *   - origin + 'direct': a PO raised on its own (company, supplier, items).
 *     Existing origins are unchanged, so earlier POs keep their source.
 *   - category_id, document_format_id (NULLable): what the PO form used to
 *     read from the order confirmation. NULL on earlier and planning POs.
 *
 * A direct PO that names a buyer owns one order_confirmations row, numbered
 * like the PO and written only by the PO (see order-confirmation.service.js).
 * It holds the buyer, currency and selling prices that allocation, dispatch,
 * proforma invoices, invoices and export documents already read, so those
 * tables and their history are untouched.
 *
 * Permissions (group Procurement)
 *   - purchase-order.sales: see / enter a PO's buyer and selling prices.
 *     Granted to every role that could see order confirmations, together with
 *     purchase-order.view (the PO is now the page those roles need).
 *   - purchase-order.allocate: granted to holders of order-confirmation.allocate.
 * The inquiry.* and order-confirmation.* permissions stay in the table, unused,
 * so that rolling back restores every role exactly.
 */

// new permission → the retired one whose holders receive it
const GRANTS = [
  ['purchase-order.sales', 'order-confirmation.view'],
  ['purchase-order.view', 'order-confirmation.view'],
  ['purchase-order.allocate', 'order-confirmation.allocate'],
];
const NEW_PERMISSIONS = ['purchase-order.sales', 'purchase-order.allocate'];

export async function up(connection) {
  await connection.query(`ALTER TABLE \`purchase_orders\`
    MODIFY \`origin\` ENUM('order_confirmation', 'material_requirement', 'material_plan', 'direct') NOT NULL DEFAULT 'order_confirmation',
    ADD COLUMN \`category_id\` BIGINT UNSIGNED NULL AFTER \`supplier_id\`,
    ADD COLUMN \`document_format_id\` BIGINT UNSIGNED NULL AFTER \`category_id\`,
    ADD CONSTRAINT \`purchase_orders_category_id_foreign\` FOREIGN KEY (\`category_id\`) REFERENCES \`categories\` (\`id\`) ON DELETE RESTRICT,
    ADD CONSTRAINT \`purchase_orders_document_format_id_foreign\` FOREIGN KEY (\`document_format_id\`) REFERENCES \`document_formats\` (\`id\`) ON DELETE RESTRICT;`);

  for (const name of NEW_PERMISSIONS) {
    await connection.query('INSERT IGNORE INTO `permissions` (name, group_name) VALUES (?, ?)', [name, 'Procurement']);
  }
  for (const [granted, held] of GRANTS) {
    await connection.query(
      `INSERT IGNORE INTO \`role_permissions\` (role_id, permission_id)
       SELECT rp.role_id, n.id FROM \`role_permissions\` rp
       JOIN \`permissions\` p ON p.id = rp.permission_id AND p.name = ?
       JOIN \`permissions\` n ON n.name = ?`,
      [held, granted]
    );
  }
}

export async function down(connection) {
  const [[{ n }]] = await connection.query("SELECT COUNT(*) AS n FROM `purchase_orders` WHERE `origin` = 'direct'");
  if (n > 0) throw new Error(`${n} purchase order(s) were raised directly; they cannot exist without this migration.`);
  // purchase-order.view stays where it was granted: earlier grants cannot be told apart.
  await connection.query('DELETE FROM `permissions` WHERE name IN (?)', [NEW_PERMISSIONS]);
  await connection.query(`ALTER TABLE \`purchase_orders\`
    DROP FOREIGN KEY \`purchase_orders_document_format_id_foreign\`,
    DROP FOREIGN KEY \`purchase_orders_category_id_foreign\`;`);
  await connection.query(`ALTER TABLE \`purchase_orders\`
    DROP COLUMN \`document_format_id\`,
    DROP COLUMN \`category_id\`,
    MODIFY \`origin\` ENUM('order_confirmation', 'material_requirement', 'material_plan') NOT NULL DEFAULT 'order_confirmation';`);
}
