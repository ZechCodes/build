use super::*;
use crate::api::v2::match_request;

#[test]
fn thread_paging_and_changes_require_distinct_selectors() {
    for suffix in [
        "",
        "?before=42&limit=1",
        "?after=42",
        "?changed_since=opaque",
        "?cursor=opaque",
    ] {
        let path = format!("/v2/threads/th9/messages{suffix}");
        let request = match_request("GET", &path).unwrap_or_else(|_| panic!("{path}"));
        assert_eq!(request.operation.id, CAPABILITY);
    }
    for suffix in [
        "?after=1&before=2",
        "?changed_since=opaque&after=1",
        "?limit=0",
        "?after=no",
        "?changed_since",
        "?limit=1&limit=2",
        "?unknown=x",
    ] {
        let path = format!("/v2/threads/th9/messages{suffix}");
        assert!(
            matches!(match_request("GET", &path), Err(Error::InvalidQuery)),
            "{path}"
        );
    }
}

#[test]
fn expired_scope_and_bad_selectors_are_distinct() {
    let original = Identity {
        database: "db",
        thread: "th9",
        generation: 0,
    };
    let before = original.encode(Seek::Change { after: 40 });
    assert_eq!(
        original.decode(&before, true).unwrap(),
        Seek::Change { after: 40 }
    );
    let restored = Identity {
        database: "restored",
        ..original
    };
    assert!(matches!(
        restored.decode(&before, true),
        Err(Error::CursorExpired)
    ));
    let new_generation = Identity {
        generation: 1,
        ..original
    };
    assert!(matches!(
        new_generation.decode(&before, true),
        Err(Error::CursorExpired)
    ));
    let tail = new_generation.encode(Seek::Change { after: 2 });
    assert_eq!(
        new_generation.decode(&tail, true).unwrap(),
        Seek::Change { after: 2 }
    );
    let other = Identity {
        thread: "other",
        ..original
    };
    assert!(matches!(
        other.decode(&before, true),
        Err(Error::InvalidCursor)
    ));
    assert!(matches!(
        original.decode("malformed!", true),
        Err(Error::InvalidCursor)
    ));
    assert!(matches!(
        original.decode(&original.encode(Seek::HistoryAfter { after: 2 }), true),
        Err(Error::InvalidCursor)
    ));
}
