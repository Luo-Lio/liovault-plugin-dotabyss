try {
  var saved = localStorage.getItem('pa-theme')
  if (saved === 'dark') document.documentElement.setAttribute('data-theme', 'dark')
  var meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', saved === 'dark' ? '#0b0818' : '#f4f0f7')
} catch (error) { /* 本地存储不可用时保持默认浅色 */ }
