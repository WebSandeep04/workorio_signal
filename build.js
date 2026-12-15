import fs from 'fs';
import { ZipArchive } from 'archiver';
import { BUILD_NUMBER } from './version.js';

const outputFileName = `workorio-signal-build-${BUILD_NUMBER}.zip`;
const output = fs.createWriteStream(outputFileName);
const archive = new ZipArchive({
  zlib: { level: 9 } // Sets the compression level
});

output.on('close', function() {
  console.log(`✅ Build successful! Created ${outputFileName}`);
  console.log(`Total size: ${(archive.pointer() / 1024 / 1024).toFixed(2)} MB`);
  console.log(`You can now deploy this zip file to your server.`);
});

archive.on('warning', function(err) {
  if (err.code === 'ENOENT') {
    console.warn(err);
  } else {
    throw err;
  }
});

archive.on('error', function(err) {
  throw err;
});

// Pipe archive data to the file
archive.pipe(output);

// Add files and directories to the zip
const filesToInclude = [
  'accounts.js',
  'aiLogs.js',
  'aiTaskDetector.js',
  'clients.js',
  'contacts.js',
  'db.js',
  'digest.js',
  'duplicateDetector.js',
  'index.js',
  'integrationLogs.js',
  'mysqlConnector.js',
  'package.json',
  'settings.js',
  'staff.js',
  'tagDetector.js',
  'taskDetector.js',
  'version.js',
  'webhook.js'
];

filesToInclude.forEach(file => {
  if (fs.existsSync(file)) {
    archive.file(file, { name: file });
  }
});

// Include the dashboard directory
if (fs.existsSync('dashboard')) {
  archive.directory('dashboard/', 'dashboard');
}

// Finalize the archive (this tells archiver we are done appending files)
archive.finalize();
