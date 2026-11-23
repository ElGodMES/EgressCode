#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface EcSourceTextManager : RCTViewManager
@end

@implementation EcSourceTextManager

RCT_EXPORT_MODULE(EcSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface EcSourceTextRunManager : RCTViewManager
@end

@implementation EcSourceTextRunManager

RCT_EXPORT_MODULE(EcSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
