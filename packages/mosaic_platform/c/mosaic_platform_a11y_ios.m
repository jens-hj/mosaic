#import <UIKit/UIKit.h>
#include "mosaic_platform.h"
#include "mosaic_platform_a11y.h"

/* SDL's first responder is a hidden UITextField with a zero frame and a
 * private backing string (including padding for backspace). Keep SDL in
 * charge of the keyboard. Give AccessKit a view at the widget's real bounds
 * with the widget's display value and interoperable UTF-16 positions. */
@interface MosaicInput : UIView <UITextInput>
@property(nonatomic, weak) UITextField *keyboard;
@property(nonatomic, strong) UITextField *display;
@property(nonatomic, weak) id<UITextInputDelegate> inputDelegate;
@property(nonatomic, copy) NSDictionary *markedTextStyle;
@property(nonatomic) struct accesskit_ios_subclassing_adapter *adapter;
@property(nonatomic) uint64_t editing;
@end

@implementation MosaicInput
- (UITextPosition *)nativePosition:(UITextPosition *)position {
    size_t i;
    if (!accesskit_ios_text_position_index((__bridge void *)position, &i) || i > _display.text.length) return nil;
    return [_display positionFromPosition:_display.beginningOfDocument offset:i];
}
- (UITextPosition *)position:(UITextPosition *)native {
    if (!native) return nil;
    NSInteger i = [_display offsetFromPosition:_display.beginningOfDocument toPosition:native];
    return (__bridge_transfer UITextPosition *)accesskit_ios_text_position_new(i);
}
- (UITextRange *)nativeRange:(UITextRange *)range {
    UITextPosition *a = [self nativePosition:range.start], *b = [self nativePosition:range.end];
    return a && b ? [_display textRangeFromPosition:a toPosition:b] : nil;
}
- (UITextRange *)range:(UITextRange *)native {
    if (!native) return nil;
    NSInteger start = [_display offsetFromPosition:_display.beginningOfDocument toPosition:native.start];
    NSInteger end = [_display offsetFromPosition:_display.beginningOfDocument toPosition:native.end];
    return (__bridge_transfer UITextRange *)accesskit_ios_text_range_new(start, end);
}
- (BOOL)hasText { return _display.hasText; }
- (BOOL)isSecureTextEntry { return _display.secureTextEntry; }
- (NSString *)accessibilityValue { return _display.text; }
- (UIAccessibilityTraits)accessibilityTraits { return _display.accessibilityTraits; }
- (void)insertText:(NSString *)text { [_keyboard insertText:text]; }
- (void)deleteBackward { [_keyboard deleteBackward]; }
- (NSString *)textInRange:(UITextRange *)range {
    UITextRange *r = [self nativeRange:range];
    return r ? [_display textInRange:r] : nil;
}
- (void)replaceRange:(UITextRange *)range withText:(NSString *)text {
    if ([self nativeRange:range]) {
        self.selectedTextRange = range;
        [_keyboard insertText:text];
    }
}
- (UITextRange *)selectedTextRange { return [self range:_display.selectedTextRange]; }
- (void)setSelectedTextRange:(UITextRange *)range {
    UITextRange *r = [self nativeRange:range];
    if (r) _display.selectedTextRange = r;
}
- (UITextRange *)markedTextRange { return nil; }
- (void)setMarkedText:(NSString *)text selectedRange:(NSRange)range { [_keyboard setMarkedText:text selectedRange:range]; }
- (void)unmarkText { [_keyboard unmarkText]; }
- (UITextPosition *)beginningOfDocument { return [self position:_display.beginningOfDocument]; }
- (UITextPosition *)endOfDocument { return [self position:_display.endOfDocument]; }
- (UITextRange *)textRangeFromPosition:(UITextPosition *)a toPosition:(UITextPosition *)b {
    UITextPosition *start = [self nativePosition:a], *end = [self nativePosition:b];
    return start && end ? [self range:[_display textRangeFromPosition:start toPosition:end]] : nil;
}
- (UITextPosition *)positionFromPosition:(UITextPosition *)p offset:(NSInteger)n {
    UITextPosition *v = [self nativePosition:p];
    return v ? [self position:[_display positionFromPosition:v offset:n]] : nil;
}
- (UITextPosition *)positionFromPosition:(UITextPosition *)p inDirection:(UITextLayoutDirection)d offset:(NSInteger)n {
    UITextPosition *v = [self nativePosition:p];
    return v ? [self position:[_display positionFromPosition:v inDirection:d offset:n]] : nil;
}
- (NSInteger)offsetFromPosition:(UITextPosition *)a toPosition:(UITextPosition *)b {
    UITextPosition *start = [self nativePosition:a], *end = [self nativePosition:b];
    return start && end ? [_display offsetFromPosition:start toPosition:end] : 0;
}
- (NSComparisonResult)comparePosition:(UITextPosition *)a toPosition:(UITextPosition *)b {
    NSInteger n = [self offsetFromPosition:a toPosition:b];
    return n > 0 ? NSOrderedAscending : n < 0 ? NSOrderedDescending : NSOrderedSame;
}
- (id<UITextInputTokenizer>)tokenizer {
    return (__bridge id<UITextInputTokenizer>)accesskit_ios_subclassing_adapter_text_tokenizer(
        _adapter, (__bridge void *)self);
}
- (UITextPosition *)positionWithinRange:(UITextRange *)range farthestInDirection:(UITextLayoutDirection)d {
    UITextRange *r = [self nativeRange:range];
    return r ? [self position:[_display positionWithinRange:r farthestInDirection:d]] : nil;
}
- (UITextRange *)characterRangeByExtendingPosition:(UITextPosition *)p inDirection:(UITextLayoutDirection)d {
    UITextPosition *v = [self nativePosition:p];
    return v ? [self range:[_display characterRangeByExtendingPosition:v inDirection:d]] : nil;
}
- (NSWritingDirection)baseWritingDirectionForPosition:(UITextPosition *)p inDirection:(UITextStorageDirection)d {
    UITextPosition *v = [self nativePosition:p];
    return v ? [_display baseWritingDirectionForPosition:v inDirection:d] : NSWritingDirectionNatural;
}
- (void)setBaseWritingDirection:(NSWritingDirection)d forRange:(UITextRange *)range {
    UITextRange *r = [self nativeRange:range];
    if (r) [_display setBaseWritingDirection:d forRange:r];
}
- (CGRect)firstRectForRange:(UITextRange *)range {
    UITextRange *r = [self nativeRange:range];
    return r ? [_display firstRectForRange:r] : CGRectZero;
}
- (CGRect)caretRectForPosition:(UITextPosition *)p {
    UITextPosition *v = [self nativePosition:p];
    return v ? [_display caretRectForPosition:v] : CGRectZero;
}
- (NSArray<UITextSelectionRect *> *)selectionRectsForRange:(UITextRange *)range {
    UITextRange *r = [self nativeRange:range];
    return r ? [_display selectionRectsForRange:r] : @[];
}
- (UITextPosition *)closestPositionToPoint:(CGPoint)p { return [self position:[_display closestPositionToPoint:p]]; }
- (UITextPosition *)closestPositionToPoint:(CGPoint)p withinRange:(UITextRange *)range {
    UITextRange *r = [self nativeRange:range];
    return r ? [self position:[_display closestPositionToPoint:p withinRange:r]] : nil;
}
- (UITextRange *)characterRangeAtPoint:(CGPoint)p { return [self range:[_display characterRangeAtPoint:p]]; }
@end

static void *attach(SDL_Window *window, void *token) {
    UIWindow *ui = (__bridge UIWindow *)SDL_GetPointerProperty(
        SDL_GetWindowProperties(window), SDL_PROP_WINDOW_UIKIT_WINDOW_POINTER, NULL);
    UIView *root = ui.rootViewController.view;
    if (!root) return NULL;
    MosaicInput *input = [MosaicInput new];
    input.adapter = accesskit_ios_subclassing_adapter_for_window((__bridge void *)ui,
        mosaic_a11y_activate, token, mosaic_a11y_action, token, mosaic_a11y_deactivate, token);
    if (!input.adapter) return NULL;
    input.userInteractionEnabled = NO;
    input.display = [UITextField new];
    [root addSubview:input];
    return (__bridge_retained void *)input;
}

void mosaic_a11y_ios_input(void *native, const MosaicA11yNode *node, const char *value, bool secure) {
    MosaicInput *input = (__bridge MosaicInput *)native;
    UIView *root = input.superview;
    UITextField *keyboard = nil;
    if (node && node->width > 0 && node->height > 0) {
        for (UIView *view in root.subviews) {
            if (view.isFirstResponder && [view isKindOfClass:UITextField.class]) {
                keyboard = (UITextField *)view;
                break;
            }
        }
    }
    if (!keyboard || node->id != input.editing) {
        if (input.editing) accesskit_ios_subclassing_adapter_clear_text_input_view(input.adapter);
        input.editing = 0;
        input.keyboard = nil;
        if (!keyboard) {
            input.display.text = nil;
            return;
        }
    }
    CGFloat scale = root.contentScaleFactor;
    input.frame = CGRectMake(node->x / scale, node->y / scale, node->width / scale, node->height / scale);
    input.display.frame = input.bounds;
    input.display.secureTextEntry = secure;
    NSString *text = [[NSString alloc] initWithBytes:value length:node->value_len encoding:NSUTF8StringEncoding];
    if (![input.display.text isEqualToString:text]) input.display.text = text;
    if (!input.editing) {
        input.keyboard = keyboard;
        input.editing = node->id;
        accesskit_ios_subclassing_adapter_set_text_input_view(input.adapter, (__bridge void *)input,
                                                            input.editing, ACCESSKIT_TREE_ID_ROOT);
    }
}

static void update(void *native, accesskit_tree_update_factory factory, void *delta) {
    MosaicInput *input = (__bridge MosaicInput *)native;
    struct accesskit_ios_queued_events *events =
        accesskit_ios_subclassing_adapter_update_if_active(input.adapter, factory, delta);
    if (events) accesskit_ios_queued_events_raise(events);
}

static void detach(void *native) {
    MosaicInput *input = (__bridge_transfer MosaicInput *)native;
    accesskit_ios_subclassing_adapter_clear_text_input_view(input.adapter);
    accesskit_ios_subclassing_adapter_free(input.adapter);
    input.adapter = NULL;
    [input removeFromSuperview];
}

const MosaicA11yDriver mosaic_a11y_driver = {attach, update, NULL, NULL, detach};
