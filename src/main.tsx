import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

// All modules are loaded and evaluated at this point; the rest is React + the 3D scene
window.__bootProgress?.(72, 'Inițializare interfață…')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
