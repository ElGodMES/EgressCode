#pragma once

#include <react/renderer/components/EcSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/EcSourceTextSpec/Props.h>
#include <react/renderer/components/EcSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char EcSourceTextRunComponentName[];

using EcSourceTextRunShadowNode =
    ConcreteViewShadowNode<EcSourceTextRunComponentName, EcSourceTextRunProps,
                           EcSourceTextRunEventEmitter, EcSourceTextRunState>;
} // namespace facebook::react
