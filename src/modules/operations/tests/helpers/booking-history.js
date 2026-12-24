import { randomUUID } from 'node:crypto';
import { pool, admin } from './admin-bookings.js';

/** Synthetic invoice and deliberately out-of-order audit trail for W-31. */
export async function addHistory(id) {
  const tx = randomUUID();
  await pool.query(
    `INSERT INTO payment_transaction(id,booking_id,type,status,amount_pence,idempotency_key,gateway_tx_ref,gateway_payment_token_encrypted,completed_at)
 VALUES ($1,$2,'DEPOSIT','SUCCEEDED',600,$3,'private-gateway','private-token',now())`,
    [tx, id, randomUUID()],
  );
  await pool.query(
    `INSERT INTO invoice(invoice_number,document_type,transaction_id,booking_id,customer_name_snapshot,billing_address_snapshot,registration_snapshot,service_name_snapshot,amount_pence)
 VALUES ('INV-000123','INVOICE',$1,$2,'Private customer','Private address','AB12CDE','Full service',600)`,
    [tx, id],
  );
  await pool.query(
    `INSERT INTO audit_event(entity_type,entity_id,actor_type,actor_user_id,actor_role_snapshot,occurred_at,action,from_state,to_state,reason)
 VALUES ('BOOKING',$1,'USER',$2,'GARAGE_ADMIN','2027-06-02 10:00Z','BOOKING_REASSIGNED','CONFIRMED','CONFIRMED','Shift change'),
 ('BOOKING',$1,'SYSTEM',null,null,'2027-06-01 10:00Z','BOOKING_CONFIRMED','PENDING_PAYMENT','CONFIRMED',null),
 ('BOOKING',gen_random_uuid(),'SYSTEM',null,null,now(),'BOOKING_EXPIRED',null,'EXPIRED','private-other'),
 ('USER',$1,'SYSTEM',null,null,now(),'STAFF_CREATED',null,null,'private-user')`,
    [id, admin.id],
  );
}
