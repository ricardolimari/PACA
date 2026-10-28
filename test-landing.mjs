const express = require('express');
const { join } = require('path');
const { existsSync } = require('fs');

const app = express();
const landingDist = join(__dirname, '..', 'dist', 'landing');
console.log('landingDist:', landingDist, existsSync(landingDist));

app.use('/landing', express.static(landingDist));
app.listen(1012, () => console.log('Test server on 1012'));