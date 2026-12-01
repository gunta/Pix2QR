//! Pix2QR shared core.
//!
//! - [`qv`] reads and writes QV payloads.
//! - The fit layer searches for an encoding within the QR byte budget.
//! - [`ffi`] exposes the C ABI declared in `core/include/px.h`.

pub mod ffi;
mod fit;
pub mod qv;

/// Errors returned by the core. The C ABI maps these onto [`ffi::PxStatus`].
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    NotQv,
    BadVersion(u8),
    NoImageSection,
    Malformed(&'static str),
    TooLarge { len: usize, capacity: usize },
    EncoderError,
    InvalidArgument(&'static str),
    BufferTooSmall,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotQv => write!(f, "not a QV payload"),
            Self::BadVersion(version) => write!(f, "unsupported QV version {version}"),
            Self::NoImageSection => write!(f, "no IMAGE section"),
            Self::Malformed(reason) => write!(f, "malformed QV payload ({reason})"),
            Self::TooLarge { len, capacity } => {
                write!(f, "size of {len} bytes exceeds capacity {capacity}")
            }
            Self::EncoderError => write!(f, "encoder error"),
            Self::InvalidArgument(reason) => write!(f, "invalid argument ({reason})"),
            Self::BufferTooSmall => write!(f, "output buffer too small"),
        }
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;
