Each fragment is JSON containing a zero-based starting byte offset, a base64 payload
and a checksum (sum of decoded byte values modulo 256). Discard any fragment with a
checksum mismatch. Valid fragments can overlap. Reconstruct the union of their byte
ranges before decoding UTF-8. The captions end at the last valid byte.
