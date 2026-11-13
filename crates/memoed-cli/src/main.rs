#![forbid(unsafe_code)]
use std::io::{self, Read, Write};
fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take((memoed_core::MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut input)?;
    let output = memoed_core::process_json(&input);
    let mut stdout = io::stdout().lock();
    stdout.write_all(&output)?;
    stdout.write_all(b"\n")
}
