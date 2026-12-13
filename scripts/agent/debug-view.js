function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => {
    const replacements = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return replacements[character];
  });
}

function renderPage(title, content) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body>
<h1>${escapeHtml(title)}</h1>
<pre>${escapeHtml(content)}</pre>
</body>
</html>`;
}

class DebugView {
  constructor(logger) {
    this.logger = logger;
  }

  handle(request, response) {
    if (request.method !== 'GET') {
      response.writeHead(405);
      response.end();
      return;
    }

    const pathname = new URL(request.url, 'http://localhost').pathname;
    const prefix = '/admin/debug/llm';
    if (pathname === prefix) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(
        renderPage('LLM request log', JSON.stringify(this.logger.listRequests(), null, 2))
      );
      return;
    }

    if (pathname.startsWith(`${prefix}/`)) {
      const requestId = pathname.slice(prefix.length + 1);
      const entry = this.logger.getRequest(requestId);
      if (!entry) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Request not found');
        return;
      }

      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(
        renderPage(`Exact LLM package ${requestId}`, JSON.stringify(entry.package, null, 2))
      );
      return;
    }

    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
  }
}

module.exports = {
  DebugView,
};
