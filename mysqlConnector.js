import mysql from 'mysql2/promise';

import { logIntegrationEvent } from './integrationLogs.js';

// Update these with your actual local MySQL credentials if they are different
const pool = mysql.createPool({
  // --- PRODUCTION CREDENTIALS ---
  host: '127.0.0.1',
  user: 'u903653304_triserv',
  password: 'UXKeERGuh3+',
  database: 'u903653304_triserv',

  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

export async function saveMessageToMySQL(msgData) {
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

    // console.log(`[MySQL] Successfully saved message from ${sender} to database.`);
    return result;
  } catch (error) {
    console.error('[MySQL Error] Failed to save message to database.');
    console.error('Reason / Error Message:', error.message);
    console.error('Error Code:', error.code);
    console.error('Full Error Details:', error);

    // Log to settings so it shows up in the UI
    // logIntegrationEvent({
    //   type: 'api',
    //   event: 'mysql_save_message',
    //   status: 'failed',
    //   detail: error.message + (error.code ? ' (' + error.code + ')' : '')
    // });
  }
}
