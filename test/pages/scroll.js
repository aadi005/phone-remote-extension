// Fill the scrollers with numbered rows so movement is visible.
function rows(id, n, label) {
  const box = document.getElementById(id);
  for (let i = 1; i <= n; i++) {
    const d = document.createElement('div');
    d.textContent = `${label} row ${i}`;
    d.style.padding = '10px';
    box.append(d);
  }
}
rows('inner', 60, 'inner');
rows('nested', 40, 'nested');
rows('focused', 60, 'focused');
const wl = document.createElement('div');
wl.style.height = '1800px';
wl.textContent = 'window filler';
document.body.insertBefore(wl, document.querySelector('.tail'));
