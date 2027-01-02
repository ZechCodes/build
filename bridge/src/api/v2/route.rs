use super::{Error, MAX_TARGET_BYTES};
use percent_encoding::percent_decode_str;
use std::collections::BTreeMap;

pub(super) fn split_target(target: &str) -> Result<(Vec<String>, Option<&str>), Error> {
    if target.len() > MAX_TARGET_BYTES {
        return Err(Error::TargetTooLong);
    }
    if !target.starts_with('/')
        || !target.is_ascii()
        || target.contains('#')
        || target
            .bytes()
            .any(|byte| byte.is_ascii_control() || byte == b' ')
    {
        return Err(Error::InvalidTarget);
    }
    let (path, query) = target
        .split_once('?')
        .map_or((target, None), |(p, q)| (p, Some(q)));
    if path != "/v2" && !path.starts_with("/v2/") {
        return Err(Error::NotFound);
    }
    let segments = path[1..]
        .split('/')
        .map(path_segment)
        .collect::<Result<_, _>>()?;
    Ok((segments, query))
}

fn path_segment(raw: &str) -> Result<String, Error> {
    let value = decode(raw).ok_or(Error::InvalidTarget)?;
    if value.is_empty() || matches!(value.as_str(), "." | "..") || value.contains(['/', '\\']) {
        return Err(Error::InvalidTarget);
    }
    Ok(value)
}

fn decode(raw: &str) -> Option<String> {
    for (index, byte) in raw.bytes().enumerate() {
        if byte == b'%'
            && !raw
                .as_bytes()
                .get(index + 1..index + 3)
                .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        {
            return None;
        }
    }
    let decoded = percent_decode_str(raw).decode_utf8().ok()?;
    (!decoded.chars().any(char::is_control)).then(|| decoded.into_owned())
}

pub(super) fn match_path(
    template: &'static str,
    path: &[String],
) -> Option<BTreeMap<&'static str, String>> {
    let mut parts = template[1..].split('/');
    let mut fields = BTreeMap::new();
    for segment in path {
        let part = parts.next()?;
        if let Some(field) = part
            .strip_prefix('{')
            .and_then(|part| part.strip_suffix('}'))
        {
            fields.insert(field, segment.clone());
        } else if part != segment {
            return None;
        }
    }
    parts.next().is_none().then_some(fields)
}

pub(crate) struct Query(BTreeMap<String, Vec<String>>);

impl Query {
    pub(super) fn parse(raw: Option<&str>) -> Result<Self, Error> {
        let mut fields = BTreeMap::<_, Vec<_>>::new();
        for field in raw
            .filter(|raw| !raw.is_empty())
            .into_iter()
            .flat_map(|raw| raw.split('&'))
        {
            let (name, value) = field.split_once('=').ok_or(Error::InvalidQuery)?;
            let name = decode(name)
                .filter(|name| !name.is_empty())
                .ok_or(Error::InvalidQuery)?;
            let value = decode(&value.replace('+', " "))
                .filter(|value| !value.is_empty())
                .ok_or(Error::InvalidQuery)?;
            fields.entry(name).or_default().push(value);
        }
        Ok(Self(fields))
    }

    pub(crate) fn many(&mut self, name: &str) -> Vec<String> {
        self.0.remove(name).unwrap_or_default()
    }

    pub(crate) fn one(&mut self, name: &str) -> Result<Option<String>, Error> {
        let mut values = self.many(name);
        if values.len() > 1 {
            return Err(Error::InvalidQuery);
        }
        Ok(values.pop())
    }

    pub(crate) fn check_empty(self) -> Result<(), Error> {
        self.0.is_empty().then_some(()).ok_or(Error::InvalidQuery)
    }
}
