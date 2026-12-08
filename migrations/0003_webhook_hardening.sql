-- core7send 0003: why a webhook delivery stopped.
--
-- Deliveries now stop, without a request, when the URL points at a non-public address or the
-- secret can't be opened, and stop at once when the endpoint answers with a redirect.
ALTER TABLE webhook_deliveries ADD COLUMN last_error TEXT;
