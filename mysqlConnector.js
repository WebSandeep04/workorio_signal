import mysql from 'mysql2/promise';

// Disabled automatically on fatal auth/connection errors in local dev so
// missing local MySQL credentials don't spam errors on every WhatsApp message.
let mysqlDisabledReason = process.env.MYSQL_ENABLED === 'false' ? 'disabled via MYSQL_ENABLED=false' : null;
let loggedDisableNotice = false;

const hasCustomUser = process.env.MYSQL_USER !== undefined;

const pool = mysql.createPool({
  // --- PRODUCTION CREDENTIALS (override via MYSQL_* env vars locally) ---
  host: process.env.MYSQL_HOST ?? '127.0.0.1',
  user: process.env.MYSQL_USER ?? 'u903653304_triserv',
  password: process.env.MYSQL_PASSWORD ?? (hasCustomUser ? '' : 'UXKeERGuh3+'),
  database: process.env.MYSQL_DATABASE ?? 'u903653304_triserv',

  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

export async function saveMessageToMySQL(msgData) {
  if (mysqlDisabledReason) {
    if (!loggedDisableNotice) {
      loggedDisableNotice = true;
      console.warn(`[MySQL] Skipping MySQL sync (${mysqlDisabledReason}). Local JSON message/task storage continues normally.`);
    }
    return null;
  }

  try {
    const { sender, sender_phone, chat, text, timestamp } = msgData;

    // The table must exist in your database for this to work.
    // Table name: signal_whatsapp_msg
    const query = `
      INSERT INTO signal_whatsapp_msg 
      (sender, sender_phone, chat, message_text, created_at) 
      VALUES (?, ?, ?, ?, ?)
    `;

    const [result] = await pool.execute(query, [
      sender || '',
      sender_phone || '',
      chat || '',
      text || '',
      timestamp || ''
    ]);

    return result;
  } catch (error) {
    if (error.code === 'ER_ACCESS_DENIED_ERROR' || error.code === 'ER_DBACCESS_DENIED_ERROR' || error.code === 'ECONNREFUSED') {
      mysqlDisabledReason = `${error.code}: ${error.message}`;
      if (!loggedDisableNotice) {
        loggedDisableNotice = true;
        console.warn(`[MySQL] Disabled MySQL sync for this run (${mysqlDisabledReason}). Local JSON message/task storage continues normally.`);
      }
      return null;
    }
    console.error('[MySQL Error] Failed to save message to database:', error.code || '', error.message);
  }
}
