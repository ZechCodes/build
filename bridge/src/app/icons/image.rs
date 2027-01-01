//! Accept only a small, complete, static raster. Never persist client bytes,
//! filenames, external URLs, profiles, text, or other source metadata.
use crate::api::ApiError;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io::Cursor;

const SIDE: u32 = 128;
const MAX_BYTES: usize = 96 * 1024;
const PIXEL_BYTES: usize = (SIDE * SIDE * 4) as usize;

pub(super) fn normalize(encoded: &str) -> Result<Vec<u8>, ApiError> {
    if encoded.len() > MAX_BYTES / 3 * 4 {
        return Err(invalid());
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| invalid())?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(invalid());
    }
    let mut source = Cursor::new(&bytes);
    let mut decoder = png::Decoder::new_with_limits(&mut source, png::Limits { bytes: 256 * 1024 });
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.ignore_checksums(false);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let header = decoder.read_header_info().map_err(|_| invalid())?;
    if (header.width, header.height) != (SIDE, SIDE) {
        return Err(invalid());
    }
    let mut reader = decoder.read_info().map_err(|_| invalid())?;
    if reader.info().animation_control.is_some() || reader.info().frame_control.is_some() {
        return Err(invalid());
    }
    let mut pixels = vec![0; PIXEL_BYTES];
    let frame = reader.next_frame(&mut pixels).map_err(|_| invalid())?;
    reader.finish().map_err(|_| invalid())?;
    drop(reader);
    if source.position() != bytes.len() as u64 {
        return Err(invalid());
    }
    encode(frame, &pixels)
}

fn encode(frame: png::OutputInfo, pixels: &[u8]) -> Result<Vec<u8>, ApiError> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, SIDE, SIDE);
    encoder.set_color(frame.color_type);
    encoder.set_depth(frame.bit_depth);
    encoder.set_compression(png::Compression::Fastest);
    let mut writer = encoder.write_header().map_err(|_| invalid())?;
    writer
        .write_image_data(&pixels[..frame.buffer_size()])
        .map_err(|_| invalid())?;
    writer.finish().map_err(|_| invalid())?;
    if bytes.len() > MAX_BYTES {
        return Err(invalid());
    }
    Ok(bytes)
}

fn invalid() -> ApiError {
    ApiError::invalid_params("Icon must be a static 128 × 128 PNG of at most 96 KiB")
}
