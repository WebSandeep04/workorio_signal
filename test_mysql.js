import { saveMessageToMySQL } from './mysqlConnector.js';

async function testDatabase() {
    console.log("Starting test with new database credentials...");
    
    const dummyMessage = {
        sender: "Test User 2",
        sender_phone: "0987654321",
        chat: "Test Chat Group",
        text: "Testing the new u903653304_demo database connection!",
        timestamp: new Date().toISOString()
    };

    console.log("Attempting to insert dummy message:", dummyMessage);
    
    const result = await saveMessageToMySQL(dummyMessage);
    
    if (result) {
        console.log("✅ SUCCESS! The message was saved to the database.");
        console.log("Result details:", result);
    } else {
        console.log("❌ FAILED. Please check the error messages above.");
    }
    
    // Exit the process
    process.exit(0);
}

testDatabase();
