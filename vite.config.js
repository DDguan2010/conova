import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'

// The official verification widget expects ReactDOM.render (React 18).
// Keep this runtime in the isolated login page, separate from the player.
function passport() {
  return {
    name: 'qishui-passport',
    generateBundle() {
      const read = file => readFileSync('scripts/qishui-sdk/' + file, 'utf8')
      const runtime = ['react', 'react-dom'].map(name => read('node_modules/' + name + '/umd/' + name + '.production.min.js'))
      const source = ['/*' + read('node_modules/react/LICENSE') + '*/', ...runtime, read('passport.js')].join('\n;\n')
      this.emitFile({ type: 'asset', fileName: 'qishui-passport.js', source })
    }
  }
}

export default defineConfig({
  plugins: [react(), passport()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:3210' },
  },
})
