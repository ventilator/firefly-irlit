//! Pure-Rust binary codecs for Firefly:
//! 1. `FFM1` `.f32.gz` float32 map stacks (RFC 1952 Gzip via `miniz_oxide`)
//! 2. True lossless 32-bit RGBA PNG encoder (RFC 2083 + Zlib via `miniz_oxide`),
//!    immune to Safari/WebKit's lossy `canvas.toDataURL("image/webp", 1.0)` behavior.

use miniz_oxide::deflate::{compress_to_vec, compress_to_vec_zlib};
use miniz_oxide::inflate::decompress_to_vec_with_limit;

pub const FFM1_MAGIC: &[u8; 4] = b"FFM1";
pub const FFM1_HEADER_BYTES: usize = 16;
/// Cap decompressed FFM1 map archives to 64 MiB to prevent gzip bomb OOMs in browser workers.
pub const MAX_GUNZIP_BYTES: usize = 64 * 1024 * 1024;

const fn build_crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            if c & 1 != 0 {
                c = 0xEDB8_8320 ^ (c >> 1);
            } else {
                c >>= 1;
            }
            k += 1;
        }
        table[i] = c;
        i += 1;
    }
    table
}

const CRC32_TABLE: [u32; 256] = build_crc32_table();

pub fn crc32_update(crc: u32, bytes: &[u8]) -> u32 {
    let mut c = !crc;
    for &b in bytes {
        c = CRC32_TABLE[((c ^ (b as u32)) & 0xFF) as usize] ^ (c >> 8);
    }
    !c
}

pub fn crc32(bytes: &[u8]) -> u32 {
    crc32_update(0, bytes)
}

/// Compresses `raw` into a standard RFC 1952 Gzip stream.
pub fn gzip_compress(raw: &[u8], level: u8) -> Vec<u8> {
    let deflated = compress_to_vec(raw, level);
    let mut out = Vec::with_capacity(10 + deflated.len() + 8);
    // ID1=0x1f, ID2=0x8b, CM=8 (deflate), FLG=0, MTIME=0, XFL=0, OS=255 (unknown)
    out.extend_from_slice(&[0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x00, 0xff]);
    out.extend_from_slice(&deflated);
    out.extend_from_slice(&crc32(raw).to_le_bytes());
    out.extend_from_slice(&(raw.len() as u32).to_le_bytes());
    out
}

/// Decompresses a standard RFC 1952 Gzip stream (supporting FEXTRA, FNAME, FCOMMENT, FHCRC,
/// and concatenated or padded streams produced by Python `gzip` or browser `CompressionStream`).
pub fn gzip_decompress(gz: &[u8]) -> Result<Vec<u8>, &'static str> {
    if gz.len() < 18 {
        return Err("Truncated gzip stream.");
    }
    if gz[0] != 0x1f || gz[1] != 0x8b {
        return Err("Invalid gzip magic header.");
    }
    if gz[2] != 8 {
        return Err("Unsupported gzip compression method.");
    }
    let flg = gz[3];
    let mut pos = 10usize;

    // FEXTRA
    if flg & 0x04 != 0 {
        if pos + 2 > gz.len() {
            return Err("Truncated gzip FEXTRA header.");
        }
        let xlen = u16::from_le_bytes([gz[pos], gz[pos + 1]]) as usize;
        pos += 2 + xlen;
    }
    // FNAME (zero-terminated)
    if flg & 0x08 != 0 {
        while pos < gz.len() && gz[pos] != 0 {
            pos += 1;
        }
        pos += 1;
    }
    // FCOMMENT (zero-terminated)
    if flg & 0x10 != 0 {
        while pos < gz.len() && gz[pos] != 0 {
            pos += 1;
        }
        pos += 1;
    }
    // FHCRC
    if flg & 0x02 != 0 {
        pos += 2;
    }
    if pos + 8 > gz.len() {
        return Err("Truncated gzip body.");
    }

    let trailer_start = gz.len() - 8;
    let deflate_slice = &gz[pos..trailer_start];
    let raw = decompress_to_vec_with_limit(deflate_slice, MAX_GUNZIP_BYTES)
        .map_err(|_| "Corrupt or oversized gzip deflate payload.")?;

    let expected_crc = u32::from_le_bytes([
        gz[trailer_start],
        gz[trailer_start + 1],
        gz[trailer_start + 2],
        gz[trailer_start + 3],
    ]);
    let expected_isize = u32::from_le_bytes([
        gz[trailer_start + 4],
        gz[trailer_start + 5],
        gz[trailer_start + 6],
        gz[trailer_start + 7],
    ]);
    if crc32(&raw) != expected_crc || (raw.len() as u32) != expected_isize {
        return Err("Gzip CRC32 or size mismatch.");
    }
    Ok(raw)
}

pub fn pack_f32_ffm1(
    flat: &[f32],
    channels: u32,
    height: u32,
    width: u32,
) -> Result<Vec<u8>, &'static str> {
    if channels < 1 || height < 1 || width < 1 {
        return Err("Invalid FFM1 dimensions.");
    }
    let expected_len = (channels as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(width as usize))
        .ok_or("FFM1 dimension overflow.")?;
    if flat.len() != expected_len {
        return Err("Packed float32 slice length does not match FFM1 dimensions.");
    }
    let payload_bytes = expected_len
        .checked_mul(4)
        .and_then(|v| v.checked_add(FFM1_HEADER_BYTES))
        .ok_or("FFM1 byte-length overflow.")?;
    let mut out = Vec::with_capacity(payload_bytes);
    out.extend_from_slice(FFM1_MAGIC);
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&width.to_le_bytes());
    for &v in flat {
        out.extend_from_slice(&v.to_bits().to_le_bytes());
    }
    Ok(out)
}

pub struct UnpackedFfm1 {
    pub channels: u32,
    pub height: u32,
    pub width: u32,
    pub data: Vec<f32>,
}

pub fn unpack_f32_ffm1(bytes: &[u8]) -> Result<UnpackedFfm1, &'static str> {
    if bytes.len() < FFM1_HEADER_BYTES {
        return Err("Truncated FFM1 header.");
    }
    if &bytes[0..4] != FFM1_MAGIC {
        return Err("Invalid FFM1 magic.");
    }
    let channels = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let height = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let width = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let count = (channels as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(width as usize))
        .ok_or("FFM1 dimension overflow.")?;
    let expected_bytes = count
        .checked_mul(4)
        .and_then(|v| v.checked_add(FFM1_HEADER_BYTES))
        .ok_or("FFM1 byte-length overflow.")?;
    if bytes.len() != expected_bytes {
        return Err("Truncated or corrupt FFM1 payload.");
    }
    let mut data = Vec::with_capacity(count);
    let body = &bytes[FFM1_HEADER_BYTES..];
    for chunk in body.chunks_exact(4) {
        let bits = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        data.push(f32::from_bits(bits));
    }
    Ok(UnpackedFfm1 {
        channels,
        height,
        width,
        data,
    })
}

pub fn encode_f32_gz(
    flat: &[f32],
    channels: u32,
    height: u32,
    width: u32,
) -> Result<Vec<u8>, &'static str> {
    let raw = pack_f32_ffm1(flat, channels, height, width)?;
    Ok(gzip_compress(&raw, 6))
}

pub fn decode_f32_gz(gz: &[u8]) -> Result<UnpackedFfm1, &'static str> {
    let raw = gzip_decompress(gz)?;
    unpack_f32_ffm1(&raw)
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let crc = crc32_update(crc32(chunk_type), data);
    out.extend_from_slice(&crc.to_be_bytes());
}

/// Encodes 8-bit RGBA pixels into a true lossless RFC 2083 PNG with Sub row filtering.
pub fn encode_png_rgba(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, &'static str> {
    if width == 0 || height == 0 {
        return Err("PNG dimensions must be positive.");
    }
    let stride = (width as usize)
        .checked_mul(4)
        .ok_or("PNG width overflow.")?;
    let expected = stride
        .checked_mul(height as usize)
        .ok_or("PNG buffer overflow.")?;
    if rgba.len() != expected {
        return Err("RGBA buffer length does not match width * height * 4.");
    }

    // Apply PNG Sub filter (filter type 1) per scanline for compact lossless compression.
    let mut filtered = Vec::with_capacity((stride + 1) * (height as usize));
    for y in 0..(height as usize) {
        filtered.push(1u8); // Sub filter
        let row = &rgba[y * stride..(y + 1) * stride];
        for i in 0..stride {
            let left = if i >= 4 { row[i - 4] } else { 0 };
            filtered.push(row[i].wrapping_sub(left));
        }
    }

    let compressed = compress_to_vec_zlib(&filtered, 6);
    let mut png = Vec::with_capacity(64 + compressed.len());
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]); // PNG signature

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // 8 bits per channel
    ihdr[9] = 6; // Color type 6 = Truecolor with alpha (RGBA)
    ihdr[10] = 0; // Deflate compression
    ihdr[11] = 0; // Adaptive filtering
    ihdr[12] = 0; // No interlace
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &compressed);
    write_png_chunk(&mut png, b"IEND", &[]);
    Ok(png)
}
