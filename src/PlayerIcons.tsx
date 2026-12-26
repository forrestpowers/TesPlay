/** Ten seconds back or forward: an arrow around the number. */
export function SkipTen({ forward = false }: { forward?: boolean }) {
  return <svg viewBox="0 0 32 32" width="38" height="38" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
    <g transform={forward ? 'matrix(-1 0 0 1 32 0)' : undefined}><path d="M10.2 7.6A11 11 0 1 1 5 17" /><path d="M14.6 3.2 9.8 7.8l5 4.4" /></g>
    <text x="16" y="21.2" textAnchor="middle" fontSize="10.5" fontWeight="800" fill="currentColor" stroke="none">10</text>
  </svg>;
}
export function ClosedCaptions() {
  return <svg viewBox="0 0 32 32" width="38" height="38" aria-hidden="true">
    <path fill="currentColor" fillRule="evenodd" d="M7 7h18a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V10a3 3 0 0 1 3-3Zm7.6 7.1c-.6-1.2-1.8-1.9-3.2-1.9-2.2 0-3.7 1.6-3.7 3.8s1.5 3.8 3.7 3.8c1.4 0 2.6-.7 3.2-1.9l-1.7-.9c-.3.6-.8.9-1.5.9-1 0-1.7-.8-1.7-1.9s.7-1.9 1.7-1.9c.7 0 1.2.3 1.5.9Zm9.4 0c-.6-1.2-1.8-1.9-3.2-1.9-2.2 0-3.7 1.6-3.7 3.8s1.5 3.8 3.7 3.8c1.4 0 2.6-.7 3.2-1.9l-1.7-.9c-.3.6-.8.9-1.5.9-1 0-1.7-.8-1.7-1.9s.7-1.9 1.7-1.9c.7 0 1.2.3 1.5.9Z" />
  </svg>;
}
