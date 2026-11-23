#import "EcSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "EcSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/EcSourceTextSpec/Props.h>
#import <react/renderer/components/EcSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface EcSourceTextRun () <RCTEcSourceTextRunViewProtocol>

@end

@implementation EcSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      EcSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const EcSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<EcSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<EcSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> EcSourceTextRunCls(void) {
  return EcSourceTextRun.class;
}

@end
