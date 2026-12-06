const express = require('express');
const app = express();
app.get('/', (req, res) => {
  res.send('<p>' + req.query.q + '</p>');
});
app.listen(3000);
