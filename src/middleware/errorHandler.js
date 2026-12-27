function isInternalDbError(err) {
  const code = String(err?.code || '');
  const message = String(err?.message || '');
  return (
    code.startsWith('ER_') ||
    err?.errno ||
    /data too long for column/i.test(message) ||
    /sql/i.test(message)
  );
}

function errorHandler(err, req, res, _next) {
  console.error('[api-error]', err);
  const status = err.status || 500;
  const hideInternal = status >= 500 && isInternalDbError(err);
  res.status(status).json({
    ok: false,
    error: hideInternal ? 'INTERNAL_ERROR' : err.code || 'INTERNAL_ERROR',
    message: hideInternal
      ? 'Something went wrong. Please try again.'
      : err.message || 'Something went wrong',
  });
}

module.exports = { errorHandler };
