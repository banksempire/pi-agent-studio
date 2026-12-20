const RESOURCE_LINE = /^Failed to load resource: the server responded with a status of (\d+)/;

const isInducedResourceLine = (message, urlPart, statuses) => {
  const match = RESOURCE_LINE.exec(message.text());
  if (!match || !statuses.includes(Number(match[1]))) return false;
  return (message.location()?.url ?? '').includes(urlPart);
};

module.exports = { isInducedResourceLine };
