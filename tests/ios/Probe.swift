import XCTest

final class Probe: XCTestCase {
    @MainActor
    func testPlatform() throws {
        continueAfterFailure = false
        let device = XCUIDevice.shared
        let bundle = ProcessInfo.processInfo.environment["PROBE_BUNDLE"] ?? "com.mosaic.app"
        let app = XCUIApplication(bundleIdentifier: bundle)
        app.activate()

        func capture(_ name: String) {
            let png = XCUIScreen.main.screenshot().pngRepresentation
            let shot = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
            shot.name = "mosaic-\(name)"
            shot.lifetime = .keepAlways
            add(shot)
        }

        let increment = app.buttons["+1"]
        let doubled = app.staticTexts["Doubled: 2"]
        XCTAssertTrue(increment.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Doubled: 0"].exists)
        capture("before")
        increment.tap()
        XCTAssertTrue(doubled.waitForExistence(timeout: 10))
        capture("increment")
        print("Tapped accessible +1, Doubled: 0 -> Doubled: 2")

        let field = app.textFields["Type, select and paste"]
        XCTAssertTrue(field.exists, app.debugDescription)
        field.tap()
        // SDL owns the hidden first responder. Tap the software keyboard
        // through UIKit, then read the value of the visible AccessKit node.
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 15))
        // A new phone can expose all keys in the accessibility tree while
        // the Slide to Type introduction still covers their hit targets.
        let intro = app.buttons["Continue"]
        if intro.waitForExistence(timeout: 5) {
            intro.tap()
            XCTAssertTrue(intro.waitForNonExistence(timeout: 10))
        }
        for letter in "mosaic" {
            let key = keyboard.keys.matching(NSPredicate(format: "label ==[c] %@", String(letter))).firstMatch
            XCTAssertTrue(key.waitForExistence(timeout: 5))
            key.tap()
        }
        // A tap returns once its touch is sent. On a loaded host, a new phone's
        // keyboard can insert the text many seconds later, so wait for the value.
        let arrived = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value ==[c] 'mosaic'"), object: field)
        _ = XCTWaiter.wait(for: [arrived], timeout: 60)
        // iOS reports upper-case key labels even when shift is off.
        capture("typed")
        let typed = field.value as? String
        print("Accessible field value: \(typed ?? "<nil>")")
        continueAfterFailure = true
        XCTAssertEqual(typed?.lowercased(), "mosaic")
        app.staticTexts["Platform probe"].tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 10))

        for (orientation, name, size) in [(UIDeviceOrientation.landscapeLeft, "landscape", "874.0×402.0"),
                                          (.portrait, "portrait", "402.0×874.0")] {
            device.orientation = orientation
            let status = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS 'safe '", size)).firstMatch
            XCTAssertTrue(status.waitForExistence(timeout: 10), app.debugDescription)
            print("\(name): \(status.label)")
            XCTAssertTrue(doubled.exists)
            capture(name)
        }

        device.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state == .runningBackgroundSuspended)
        app.activate()
        XCTAssertTrue(doubled.waitForExistence(timeout: 10))
        capture("returned")
        print("Home and activate preserved Doubled: 2")

        app.buttons["Open link"].tap()
        let browser = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(browser.wait(for: .runningForeground, timeout: 15))
        app.activate()
        XCTAssertTrue(doubled.waitForExistence(timeout: 10))
        print("Open link activated Safari and returned")
    }
}
