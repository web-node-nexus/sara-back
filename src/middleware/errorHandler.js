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

function validationMessage(issue) {
  const field = (issue.path || []).join('.');
  return field ? `${field}: ${issue.message}` : issue.message;
}

function errorHandler(err, req, res, _next) {
  if (err?.name === 'ZodError' && Array.isArray(err.issues)) {
    return res.status(400).json({
      ok: false,
      error: 'VALIDATION_ERROR',
      message: validationMessage(err.issues[0] || { message: 'Invalid request' }),
      fields: err.issues.map((i) => ({ path: i.path, message: i.message })),
    });
  }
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
