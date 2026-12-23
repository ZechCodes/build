//! Disk usage of a project while the drive its workspaces are on is away.
use super::super::project_details::{disk, measured};
use super::*;
use crate::project_details::wire::{DiskItem, DiskMeasurement, DiskStatus};

fn item<'a>(measurement: &'a DiskMeasurement, name: &str) -> &'a DiskItem {
    let found = measurement.items.iter().find(|item| item.name == name);
    found.unwrap_or_else(|| panic!("no {name} in {measurement:?}"))
}

#[test]
fn a_lost_drive_keeps_the_workspaces_last_size_and_the_total_is_partial() {
    let (mut fixture, _old) = Fixture::new();
    fixture.placed();
    let before = measured(&fixture.app, &fixture.project)
        .measurement
        .unwrap();
    assert!(!before.partial && !before.drive_unavailable, "{before:?}");

    fixture.unplug();
    let after = measured(&fixture.app, &fixture.project)
        .measurement
        .unwrap();
    assert!(after.partial && after.drive_unavailable, "{after:?}");
    let (was, is) = (item(&before, "Placed"), item(&after, "Placed"));
    assert_eq!(is.status, DiskStatus::DriveUnavailable);
    assert_eq!((is.bytes, &is.measured_at), (was.bytes, &was.measured_at));
    assert_eq!(item(&after, "Old").status, DiskStatus::Ok);
}

#[test]
fn a_restart_without_the_drive_hides_its_workspaces_and_says_so() {
    let (mut fixture, _old) = Fixture::new();
    fixture.placed();
    fixture.unplug();
    fixture.restart();
    assert_eq!(disk(&fixture.app, &fixture.project).measurement, None);
    let measurement = measured(&fixture.app, &fixture.project)
        .measurement
        .unwrap();
    assert!(measurement.items.iter().all(|item| item.name != "Placed"));
    assert!(measurement.partial && measurement.drive_unavailable);

    fixture.replug();
    fixture.restart();
    let whole = measured(&fixture.app, &fixture.project)
        .measurement
        .unwrap();
    assert!(!whole.partial, "{whole:?}");
    item(&whole, "Placed");
}
