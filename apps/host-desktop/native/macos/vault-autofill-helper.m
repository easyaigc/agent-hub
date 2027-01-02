#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <Foundation/Foundation.h>
#import <unistd.h>

static void emitJson(NSDictionary *dict) {
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
  if (data) {
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
  }
}

static NSData *readStdinAll(void) {
  return [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
}

static NSDictionary *readAxInfo(pid_t pid) {
  if (!AXIsProcessTrusted()) {
    return @{@"windowTitle": @"", @"focusedRole": @"", @"isSecureField": @NO};
  }
  AXUIElementRef appEl = AXUIElementCreateApplication(pid);
  if (!appEl) {
    return @{@"windowTitle": @"", @"focusedRole": @"", @"isSecureField": @NO};
  }

  NSString *windowTitle = @"";
  CFTypeRef winRef = NULL;
  if (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &winRef) == kAXErrorSuccess && winRef) {
    CFTypeRef titleRef = NULL;
    if (AXUIElementCopyAttributeValue((AXUIElementRef)winRef, kAXTitleAttribute, &titleRef) == kAXErrorSuccess && titleRef) {
      if (CFGetTypeID(titleRef) == CFStringGetTypeID()) {
        windowTitle = [(__bridge NSString *)titleRef copy];
      }
      CFRelease(titleRef);
    }
    CFRelease(winRef);
  }

  NSString *focusedRole = @"";
  BOOL isSecure = NO;
  CFTypeRef elRef = NULL;
  if (AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute, &elRef) == kAXErrorSuccess && elRef) {
    CFTypeRef roleRef = NULL;
    if (AXUIElementCopyAttributeValue((AXUIElementRef)elRef, kAXRoleAttribute, &roleRef) == kAXErrorSuccess && roleRef) {
      if (CFGetTypeID(roleRef) == CFStringGetTypeID()) {
        focusedRole = [(__bridge NSString *)roleRef copy];
      }
      CFRelease(roleRef);
    }
    CFTypeRef subRef = NULL;
    if (AXUIElementCopyAttributeValue((AXUIElementRef)elRef, kAXSubroleAttribute, &subRef) == kAXErrorSuccess && subRef) {
      if (CFGetTypeID(subRef) == CFStringGetTypeID()) {
        NSString *sub = (__bridge NSString *)subRef;
        if ([sub isEqualToString:(__bridge NSString *)kAXSecureTextFieldSubrole]) {
          isSecure = YES;
        }
      }
      CFRelease(subRef);
    }
    CFRelease(elRef);
  }
  CFRelease(appEl);

  return @{
    @"windowTitle": windowTitle ?: @"",
    @"focusedRole": focusedRole ?: @"",
    @"isSecureField": @(isSecure),
  };
}

static void handleInspectFrontmost(void) {
  BOOL trusted = AXIsProcessTrusted();
  BOOL secureInput = IsSecureEventInputEnabled();
  NSRunningApplication *app = [[NSWorkspace sharedWorkspace] frontmostApplication];
  if (!app) {
    emitJson(@{
      @"ok": @NO,
      @"errorCode": @"NO_FRONTMOST_APP",
      @"accessibilityTrusted": @(trusted),
      @"secureEventInput": @(secureInput),
    });
    return;
  }
  pid_t pid = app.processIdentifier;
  NSString *bundleId = app.bundleIdentifier ?: @"";
  NSString *appName = app.localizedName ?: bundleId;
  NSDictionary *ax = readAxInfo(pid);
  emitJson(@{
    @"ok": @YES,
    @"platform": @"darwin",
    @"pid": @(pid),
    @"appIdentifier": bundleId,
    @"appName": appName,
    @"windowTitle": ax[@"windowTitle"],
    @"focusedRole": ax[@"focusedRole"],
    @"isSecureField": ax[@"isSecureField"],
    @"accessibilityTrusted": @(trusted),
    @"secureEventInput": @(secureInput),
  });
}

static BOOL hasActiveModifiers(void) {
  CGEventFlags flags = CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState);
  CGEventFlags mask =
      kCGEventFlagMaskCommand | kCGEventFlagMaskShift | kCGEventFlagMaskAlternate | kCGEventFlagMaskControl;
  return (flags & mask) != 0;
}

static NSString *waitForTargetAndModifiers(pid_t expectedPid, NSString *expectedBundleId) {
  NSRunningApplication *target = [NSRunningApplication runningApplicationWithProcessIdentifier:expectedPid];
  if (!target) {
    return @"TARGET_PROCESS_GONE";
  }
  [target activateWithOptions:NSApplicationActivateIgnoringOtherApps];

  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:0.75];
  BOOL targetFocused = NO;
  BOOL modsReleased = NO;
  while ([[NSDate date] compare:deadline] == NSOrderedAscending) {
    NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
    if (front && front.processIdentifier == expectedPid) {
      BOOL bundleOk = (!expectedBundleId || expectedBundleId.length == 0 ||
                       [front.bundleIdentifier isEqualToString:expectedBundleId]);
      targetFocused = bundleOk;
    } else {
      targetFocused = NO;
    }
    modsReleased = !hasActiveModifiers();
    if (targetFocused && modsReleased) {
      usleep(40000);
      return nil;
    }
    usleep(20000);
  }
  if (!targetFocused) return @"TARGET_CHANGED";
  return @"MODIFIERS_STUCK";
}

static BOOL postUnicodeText(NSString *text, CGEventSourceRef source) {
  NSUInteger total = text.length;
  if (total == 0) return YES;
  // Apple CGEventKeyboardSetUnicodeString safely accepts <= 16 UTF-16 code units per event
  const NSUInteger chunkSize = 16;
  UniChar buf[16];
  NSUInteger offset = 0;
  while (offset < total) {
    NSUInteger len = MIN(chunkSize, total - offset);
    [text getCharacters:buf range:NSMakeRange(offset, len)];
    CGEventRef down = CGEventCreateKeyboardEvent(source, 0, true);
    CGEventRef up = CGEventCreateKeyboardEvent(source, 0, false);
    if (!down || !up) {
      if (down) CFRelease(down);
      if (up) CFRelease(up);
      return NO;
    }
    CGEventSetFlags(down, 0);
    CGEventSetFlags(up, 0);
    CGEventKeyboardSetUnicodeString(down, (UniCharCount)len, buf);
    CGEventKeyboardSetUnicodeString(up, (UniCharCount)len, buf);
    CGEventPost(kCGHIDEventTap, down);
    usleep(6000);
    CGEventPost(kCGHIDEventTap, up);
    usleep(8000);
    CFRelease(down);
    CFRelease(up);
    offset += len;
  }
  return YES;
}

static BOOL postVirtualKey(CGKeyCode code, CGEventSourceRef source) {
  CGEventRef down = CGEventCreateKeyboardEvent(source, code, true);
  CGEventRef up = CGEventCreateKeyboardEvent(source, code, false);
  if (!down || !up) {
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return NO;
  }
  CGEventSetFlags(down, 0);
  CGEventSetFlags(up, 0);
  CGEventPost(kCGHIDEventTap, down);
  usleep(8000);
  CGEventPost(kCGHIDEventTap, up);
  usleep(35000);
  CFRelease(down);
  CFRelease(up);
  return YES;
}

static void handleTypeSequence(void) {
  if (!AXIsProcessTrusted()) {
    emitJson(@{
      @"ok": @NO,
      @"completedSteps": @0,
      @"errorCode": @"ACCESSIBILITY_DENIED",
      @"message": @"需要开启 macOS 辅助功能权限才能向本地应用自动回填",
    });
    return;
  }
  if (IsSecureEventInputEnabled()) {
    emitJson(@{
      @"ok": @NO,
      @"completedSteps": @0,
      @"errorCode": @"SECURE_EVENT_INPUT_ACTIVE",
      @"message": @"当前目标应用开启了安全输入保护（Secure Event Input），已中止键入，请改用安全复制",
    });
    return;
  }

  NSData *stdinData = readStdinAll();
  NSError *err = nil;
  id parsed = [NSJSONSerialization JSONObjectWithData:stdinData options:0 error:&err];
  if (![parsed isKindOfClass:[NSDictionary class]]) {
    emitJson(@{@"ok": @NO, @"completedSteps": @0, @"errorCode": @"INVALID_INPUT", @"message": @"Invalid JSON"});
    return;
  }
  NSDictionary *input = (NSDictionary *)parsed;
  pid_t expectedPid = (pid_t)[input[@"expectedPid"] intValue];
  NSString *expectedBundleId = [input[@"expectedBundleId"] isKindOfClass:[NSString class]] ? input[@"expectedBundleId"] : nil;
  NSArray *steps = [input[@"steps"] isKindOfClass:[NSArray class]] ? input[@"steps"] : @[];
  BOOL verifyAfterTab = [input[@"verifySecureAfterTab"] boolValue];

  NSString *waitErr = waitForTargetAndModifiers(expectedPid, expectedBundleId);
  if (waitErr) {
    emitJson(@{
      @"ok": @NO,
      @"completedSteps": @0,
      @"errorCode": waitErr,
      @"message": [waitErr isEqualToString:@"MODIFIERS_STUCK"]
        ? @"检测到快捷键修饰键尚未松开，已安全取消自动回填"
        : @"目标应用窗口已变化，已安全取消自动回填",
    });
    return;
  }

  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  if (!source) {
    emitJson(@{@"ok": @NO, @"completedSteps": @0, @"errorCode": @"EVENT_SOURCE_UNAVAILABLE", @"message": @"无法创建键盘事件源"});
    return;
  }

  NSInteger completed = 0;
  for (NSUInteger i = 0; i < steps.count; i++) {
    NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
    if (!front || front.processIdentifier != expectedPid) {
      CFRelease(source);
      emitJson(@{
        @"ok": @NO,
        @"completedSteps": @(completed),
        @"errorCode": @"TARGET_CHANGED_MID_TYPE",
        @"message": @"回填过程中前景窗口变化，已立即中止",
      });
      return;
    }
    if (IsSecureEventInputEnabled()) {
      CFRelease(source);
      emitJson(@{
        @"ok": @NO,
        @"completedSteps": @(completed),
        @"errorCode": @"SECURE_EVENT_INPUT_ACTIVE",
        @"message": @"目标应用进入安全输入模式，已中止后续键入",
      });
      return;
    }

    NSDictionary *step = [steps[i] isKindOfClass:[NSDictionary class]] ? steps[i] : nil;
    NSString *kind = step[@"kind"];
    BOOL isSecretStep = [step[@"isSecret"] boolValue];
    if ([kind isEqualToString:@"text"]) {
      if (isSecretStep && verifyAfterTab) {
        NSDictionary *axCheck = readAxInfo(expectedPid);
        NSString *focusedRole = [axCheck[@"focusedRole"] isKindOfClass:[NSString class]] ? axCheck[@"focusedRole"] : @"";
        BOOL isSecureField = [axCheck[@"isSecureField"] boolValue];
        // When AX reports a concrete text field role that is explicitly NOT a secure field, abort before typing password.
        if (focusedRole.length > 0 && !isSecureField) {
          CFRelease(source);
          emitJson(@{
            @"ok": @NO,
            @"completedSteps": @(completed),
            @"errorCode": @"NOT_SECURE_PASSWORD_FIELD",
            @"message": @"当前聚焦控件不是受保护密码输入框，已安全中止键入",
          });
          return;
        }
      }
      NSString *val = [step[@"value"] isKindOfClass:[NSString class]] ? step[@"value"] : @"";
      if (!postUnicodeText(val, source)) {
        CFRelease(source);
        emitJson(@{@"ok": @NO, @"completedSteps": @(completed), @"errorCode": @"CG_EVENT_POST_FAILED", @"message": @"键盘事件发送失败"});
        return;
      }
      completed += 1;
    } else if ([kind isEqualToString:@"key"]) {
      NSString *key = [step[@"key"] isKindOfClass:[NSString class]] ? step[@"key"] : @"";
      CGKeyCode keyCode = 0xFFFF;
      if ([key isEqualToString:@"tab"]) keyCode = (CGKeyCode)kVK_Tab;
      else if ([key isEqualToString:@"enter"]) keyCode = (CGKeyCode)kVK_Return;
      if (keyCode == 0xFFFF || !postVirtualKey(keyCode, source)) {
        CFRelease(source);
        emitJson(@{@"ok": @NO, @"completedSteps": @(completed), @"errorCode": @"UNSUPPORTED_KEY", @"message": @"不支持的按键步骤"});
        return;
      }
      completed += 1;
      if ([key isEqualToString:@"tab"] && verifyAfterTab && i + 1 < steps.count) {
        usleep(40000);
        NSRunningApplication *after = [[NSWorkspace sharedWorkspace] frontmostApplication];
        if (!after || after.processIdentifier != expectedPid) {
          CFRelease(source);
          emitJson(@{
            @"ok": @NO,
            @"completedSteps": @(completed),
            @"errorCode": @"TARGET_CHANGED_AFTER_TAB",
            @"message": @"切换输入框后目标窗口已变化，已安全停止",
          });
          return;
        }
      }
    }
  }

  CFRelease(source);
  emitJson(@{@"ok": @YES, @"completedSteps": @(completed)});
}

static void handleCopyConcealed(void) {
  NSData *stdinData = readStdinAll();
  id parsed = [NSJSONSerialization JSONObjectWithData:stdinData options:0 error:nil];
  if (![parsed isKindOfClass:[NSDictionary class]] || ![parsed[@"text"] isKindOfClass:[NSString class]]) {
    emitJson(@{@"ok": @NO, @"errorCode": @"INVALID_INPUT"});
    return;
  }
  NSString *text = parsed[@"text"];
  NSPasteboard *pb = [NSPasteboard generalPasteboard];
  NSPasteboardType concealed = @"org.nspasteboard.ConcealedType";
  [pb declareTypes:@[NSPasteboardTypeString, concealed] owner:nil];
  BOOL ok = [pb setString:text forType:NSPasteboardTypeString];
  [pb setData:[NSData data] forType:concealed];
  emitJson(@{@"ok": @(ok), @"changeCount": @(pb.changeCount)});
}

static void handleClearClipboardIfMatch(void) {
  NSData *stdinData = readStdinAll();
  id parsed = [NSJSONSerialization JSONObjectWithData:stdinData options:0 error:nil];
  if (![parsed isKindOfClass:[NSDictionary class]] || !parsed[@"expectedChangeCount"]) {
    emitJson(@{@"ok": @NO, @"errorCode": @"INVALID_INPUT"});
    return;
  }
  NSInteger expected = [parsed[@"expectedChangeCount"] integerValue];
  NSPasteboard *pb = [NSPasteboard generalPasteboard];
  NSInteger current = pb.changeCount;
  if (current == expected) {
    [pb clearContents];
    emitJson(@{@"ok": @YES, @"cleared": @YES, @"currentChangeCount": @(pb.changeCount)});
  } else {
    emitJson(@{@"ok": @YES, @"cleared": @NO, @"currentChangeCount": @(current)});
  }
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc < 2) {
      emitJson(@{@"ok": @NO, @"errorCode": @"UNKNOWN_COMMAND"});
      return 2;
    }
    NSString *cmd = [NSString stringWithUTF8String:argv[1]];
    if ([cmd isEqualToString:@"--version"]) {
      printf("1.0.0\n");
      return 0;
    }
    if ([cmd isEqualToString:@"inspect-frontmost"]) {
      handleInspectFrontmost();
      return 0;
    }
    if ([cmd isEqualToString:@"type-sequence"]) {
      handleTypeSequence();
      return 0;
    }
    if ([cmd isEqualToString:@"copy-concealed"]) {
      handleCopyConcealed();
      return 0;
    }
    if ([cmd isEqualToString:@"clear-clipboard-if-match"]) {
      handleClearClipboardIfMatch();
      return 0;
    }
    emitJson(@{@"ok": @NO, @"errorCode": @"UNKNOWN_COMMAND"});
    return 2;
  }
}
