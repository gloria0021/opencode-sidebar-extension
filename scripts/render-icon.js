// Rasterize the colored gallery mark (media/opencode_gallery.svg) into the PNG
// used as the extension gallery icon (package.json "icon"). vsce rejects SVG
// icons, so this produces media/icon.png. Run: npm run icon
const fs = require('fs');
const path = require('path');
const { Resvg } = require('@resvg/resvg-js');

const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'media', 'opencode_gallery.svg'), 'utf8');
const resvg = new Resvg(svg, {
  fitTo: { mode: 'width', value: 256 },
  background: 'rgba(0,0,0,0)'
});
const png = resvg.render().asPng();
fs.writeFileSync(path.join(root, 'media', 'icon.png'), png);
console.log(`wrote media/icon.png (${png.length} bytes, 256x256)`);
