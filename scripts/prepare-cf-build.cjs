/**
 * Runs after "cds build --production" (see mta.yaml -> build-parameters -> before-all):
 *   1. copies the SAPUI5 app into gen/srv/app, so the CAP server serves it at
 *      /policy-ui/webapp/index.html (the approuter forwards all requests to the CAP server)
 *   2. adds the Node.js "engines" of the root package.json to the PostgreSQL deployer,
 *      so Cloud Foundry uses a Node.js version supported by CAP 10 (>= 22.12)
 */
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const gen = path.join(root, 'gen')

// 1. UI -> gen/srv/app/policy-ui
const from = path.join(root, 'app', 'policy-ui')
const to = path.join(gen, 'srv', 'app', 'policy-ui')
fs.rmSync(to, { recursive: true, force: true })
fs.cpSync(from, to, { recursive: true })
console.log(`[prepare-cf-build] copied ${path.relative(root, from)} -> ${path.relative(root, to)}`)

// 2. engines for gen/pg and gen/srv
const { engines } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
for (const dir of ['pg', 'srv']) {
  const file = path.join(gen, dir, 'package.json')
  if (!fs.existsSync(file)) continue
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
  pkg.engines = engines
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2))
  console.log(`[prepare-cf-build] ${path.relative(root, file)}: engines.node = ${engines.node}`)
}
